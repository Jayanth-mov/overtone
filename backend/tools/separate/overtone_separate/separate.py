"""The ``separate`` and ``setup`` commands."""

from __future__ import annotations

import json
import math
import os
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import TOOL_NAME, __version__, memory
from .audio import SAMPLE_RATE, AudioInput, StemWriter, load_input
from .download import ensure_model, missing_files, model_dir
from .protocol import Emitter, ProgressRange
from .registry import MODELS, QUALITY_MODELS, ModelSpec, resolve


class ToolError(RuntimeError):
    """An expected failure with a message meant for the user (no traceback needed)."""

    def __init__(self, message: str, exit_code: int = 1) -> None:
        super().__init__(message)
        self.exit_code = exit_code


class OutputError(ToolError):
    """The stems could not be written (disk full, no permission).

    Raised instead of the underlying OSError / libsndfile RuntimeError so that the Apple-GPU
    -> CPU retry in :func:`run_separate`, which is meant for model failures, does not redo
    minutes of separation only to hit the same write error again.
    """

    def __init__(self, message: str) -> None:
        super().__init__(message, 6)


@dataclass
class SeparateOptions:
    input: Path
    out: Path
    quality: str = "best"
    model: str | None = None
    device: str = "auto"
    precision: str = "auto"
    overlap: float | None = None
    models_dir: Path | None = None
    download: bool = True


def default_models_dir() -> Path:
    env = os.environ.get("OVERTONE_MODELS_DIR")
    if env:
        return Path(env)
    # backend/tools/separate/overtone_separate/separate.py -> project root/models
    return Path(__file__).resolve().parents[4] / "models"


def _choose_precision(requested: str, device, spec: ModelSpec, emitter: Emitter) -> str:
    """The precision the model will actually run in (the value reported in the logs).

    float16 autocast is implemented and validated for BS-RoFormer on MPS only (stems within
    -40 dB of float32, ~25 % faster).  Demucs always runs in float32: its back-end has no
    float16 path, so a float16 request for it falls back with a warning instead of being
    silently ignored while the logs claimed fp16.
    """
    requested = (requested or "auto").lower()
    if requested not in ("auto", "fp32", "fp16"):
        raise ToolError(f"unknown precision {requested!r} (use auto, fp32 or fp16)", 2)
    fp16_ok = device.type == "mps" and spec.arch == "bs_roformer"
    if requested == "auto":
        return "fp16" if fp16_ok else "fp32"
    if requested == "fp16" and not fp16_ok:
        reason = "only used on the Apple GPU" if device.type != "mps" else f"not supported for {spec.title}"
        emitter.log(f"float16 is {reason}; running in float32", "warning")
        return "fp32"
    return requested


def _write_json_atomic(path: Path, doc: dict) -> None:
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(doc, indent=2, allow_nan=False) + "\n")
    os.replace(tmp, path)


class _Stats:
    """Running statistics over the delivered stems (reconstruction error vs the mix)."""

    def __init__(self, x: np.ndarray) -> None:
        self.x = x
        self.pos = 0
        self.mix_energy = 0.0
        self.residual_energy = 0.0

    def update(self, block: np.ndarray) -> None:
        n = block.shape[-1]
        mix = self.x[:, self.pos:self.pos + n]
        residual = mix - block.sum(axis=0)
        self.mix_energy += float(np.square(mix, dtype=np.float64).sum())
        self.residual_energy += float(np.square(residual, dtype=np.float64).sum())
        self.pos += n

    @property
    def residual_db(self) -> float | None:
        if self.mix_energy <= 0:
            return None
        return 10 * math.log10(max(self.residual_energy, 1e-20) / self.mix_energy)


def _mps_allocated_bytes() -> int:
    """Memory the MPS driver has allocated, or 0 if PyTorch cannot tell (statistics only:
    a failing query must never fail a separation)."""
    try:
        import torch

        return int(torch.mps.driver_allocated_memory())
    except Exception:  # noqa: BLE001
        return 0


def _separate_once(audio: AudioInput, spec: ModelSpec, files: list[Path], device, precision: str,
                   opts: SeparateOptions, emitter: Emitter, bar: ProgressRange) -> dict:
    """Load the model on ``device`` and write the stems.  Returns run statistics.

    Failures to create or write the stem files are raised as :class:`OutputError`; anything
    else that goes wrong comes from the model (and may be worth retrying on the CPU).
    """
    from .backends import make_backend

    load_bar, run_bar = bar.sub(0.0, 0.06), bar.sub(0.06, 1.0)
    backend = make_backend(spec, files, device, precision, overlap=opts.overlap)  # nothing loaded yet
    # Open the outputs before loading the model: an unwritable --out fails in a second.
    try:
        writer = StemWriter(opts.out, spec.stems, audio.num_samples)
    except (OSError, RuntimeError) as exc:  # sf.LibsndfileError is a RuntimeError
        raise OutputError(f"cannot create the stem files in {opts.out}: {exc}") from exc
    stats = _Stats(audio.samples)
    mps_peak = 0
    try:
        load_bar(0.0, f"Loading {spec.title} on {device.type.upper()}", force=True)
        backend.load()
        emitter.log(f"loaded {spec.title} on {device.type} ({precision}) in {backend.load_s:.1f} s")
        load_bar(1.0, f"Loaded {spec.title}")

        plan = backend.plan(audio.num_samples)
        order = [spec.sources.index(s) for s in spec.stems]  # model output order -> canonical order
        started = time.monotonic()

        def sink(block: np.ndarray) -> None:
            canonical = block[order]
            stats.update(canonical)
            try:
                writer.write(canonical)
            except (OSError, RuntimeError) as exc:
                raise OutputError(f"cannot write the stems to {opts.out}: {exc}") from exc

        def on_chunk(done: int, total: int) -> None:
            nonlocal mps_peak
            if device.type == "mps":
                mps_peak = max(mps_peak, _mps_allocated_bytes())
            elapsed = time.monotonic() - started
            eta = elapsed / done * (total - done)
            run_bar(done / total, f"Separating (chunk {done}/{total}, ~{math.ceil(eta)} s left)",
                    force=done == total)

        run_bar(0.0, f"Separating (chunk 0/{plan.num_chunks})", force=True)
        backend.separate(audio.samples, sink, on_chunk)
        try:
            stems = writer.finish()
        except OSError as exc:
            raise OutputError(f"cannot finish the stem files in {opts.out}: {exc}") from exc
    except BaseException:
        writer.abort()
        raise
    finally:
        backend.unload()
    return {
        "stems": stems,
        "separate_s": time.monotonic() - started,
        "load_s": backend.load_s,
        "chunks": plan.num_chunks,
        "clipped": dict(writer.clipped),
        "peaks": dict(writer.peak),
        "residual_db": stats.residual_db,
        "mps_peak_gib": round(mps_peak / 2**30, 2) if mps_peak else None,
        "nonfinite": backend.nonfinite,
        "fp32_retries": backend.fp32_retries,
    }


def run_separate(opts: SeparateOptions, emitter: Emitter) -> list[str]:
    started = time.monotonic()
    from .engine import DeviceError, pick_device

    try:
        spec = resolve(opts.quality, opts.model)
    except ValueError as exc:
        raise ToolError(str(exc), 2) from exc
    if opts.overlap is not None:
        if spec.arch == "bs_roformer" and not (math.isfinite(opts.overlap) and opts.overlap == int(opts.overlap)
                                               and 1 <= opts.overlap <= spec.inference["chunk_size"]):
            raise ToolError("--overlap for BS-RoFormer is the number of predictions per sample (1, 2, 3, ...)", 2)
        if spec.arch == "demucs" and not 0.0 <= opts.overlap < 1.0:
            raise ToolError("--overlap for Demucs is a fraction in [0, 1)", 2)
    models_dir = opts.models_dir or default_models_dir()
    opts.out.mkdir(parents=True, exist_ok=True)
    bar = ProgressRange(emitter, 0.0, 1.0)

    bar(0.0, f"Reading {opts.input.name}", force=True)
    from .audio import AudioError

    try:
        audio = load_input(opts.input)
    except AudioError as exc:
        raise ToolError(str(exc), 3) from exc
    emitter.log(f"input {opts.input.name}: {audio.duration_s:.2f} s, {audio.source_rate} Hz, "
                f"{audio.source_channels} ch, {audio.source_format}, {audio.num_samples} samples")
    for note in audio.notes:
        emitter.log(note, "warning")
    read_end = 0.02

    # Weights: normally installed by `setup`; fetched here on first use if missing.
    missing = missing_files(models_dir, spec)
    if missing and not opts.download:
        raise ToolError(f"model weights for {spec.title} are missing from {model_dir(models_dir, spec)} "
                        "(run scripts/setup.sh)", 4)
    dl_end = 0.12 if missing else read_end
    if missing:
        emitter.log(f"downloading {spec.title} weights ({sum(m.size for m in missing) / 1e6:.0f} MB) "
                    f"into {model_dir(models_dir, spec)}")
    from .download import DownloadError

    try:
        files = ensure_model(models_dir, spec, force_verify=False, progress=bar.sub(read_end, dl_end),
                             log=lambda m, lvl="info": emitter.log(m, lvl), allow_download=opts.download)
    except DownloadError as exc:
        raise ToolError(str(exc), 4) from exc

    try:
        device = pick_device(opts.device)
    except DeviceError as exc:
        raise ToolError(str(exc), 5) from exc
    precision = _choose_precision(opts.precision, device, spec, emitter)

    run_bar = bar.sub(dl_end, 0.995)
    try:
        stats = _separate_once(audio, spec, files, device, precision, opts, emitter, run_bar)
    except ToolError:  # includes OutputError: a write failure would only repeat on the CPU
        raise
    except (RuntimeError, MemoryError) as exc:
        if device.type != "mps" or (opts.device or "auto").lower() != "auto":
            raise
        # The Apple GPU path failed (e.g. out of GPU memory or an unsupported operation):
        # redo the whole separation on the CPU rather than failing the stage.
        emitter.log(f"separation on the Apple GPU failed ({type(exc).__name__}: {exc}); retrying on the CPU",
                    "warning")
        device = pick_device("cpu")
        precision = "fp32"
        # The bar never goes backwards: give the CPU run the part of it that is still left,
        # so its chunks keep moving the bar instead of being clamped until they catch up.
        retry_bar = ProgressRange(emitter, min(emitter.last_progress, 0.99), 0.995)
        stats = _separate_once(audio, spec, files, device, precision, opts, emitter, retry_bar)

    elapsed = time.monotonic() - started
    sep_path = opts.out / "separation.json"
    doc = {
        "tool": {"name": TOOL_NAME, "version": __version__, "model": spec.title, "device": device.type,
                 "elapsed_s": round(elapsed, 3)},
        "stems": {name: f"{name}.wav" for name in spec.stems},
        "sample_rate": SAMPLE_RATE,
        "num_samples": audio.num_samples,
    }
    try:
        _write_json_atomic(sep_path, doc)
    except OSError as exc:
        raise OutputError(f"cannot write {sep_path}: {exc}") from exc

    rtf = stats["separate_s"] / max(audio.duration_s, 1e-9)
    mem = memory.summary()
    emitter.log(
        f"separated {audio.duration_s:.1f} s into {len(spec.stems)} stems with {spec.title} on {device.type} "
        f"({precision}) in {elapsed:.1f} s total: model load {stats['load_s']:.1f} s, "
        f"{stats['chunks']} chunks in {stats['separate_s']:.1f} s ({rtf:.2f}x audio duration)"
    )
    residual = stats["residual_db"]
    emitter.log(
        "memory: " + ", ".join(f"{k} {v}" for k, v in mem.items())
        + (f", mps_peak_gib {stats['mps_peak_gib']}" if stats["mps_peak_gib"] else "")
        + (f"; mix minus sum of stems: {residual:.1f} dB relative to the mix" if residual is not None else "")
    )
    clipped = {k: v for k, v in stats["clipped"].items() if v}
    if clipped:
        emitter.log("clipped samples (stem louder than full scale): "
                    + ", ".join(f"{k} {v} (peak {stats['peaks'][k]:.2f})" for k, v in clipped.items()), "warning")
    if stats["fp32_retries"]:
        emitter.log(f"float16 overflowed in {stats['fp32_retries']} chunk(s); they were recomputed in float32",
                    "warning")
    if stats["nonfinite"]:
        emitter.log(f"the model produced {stats['nonfinite']} NaN/inf output values; they were replaced by "
                    "silence", "warning")
    bar(1.0, "Done", force=True)
    return [str(sep_path.resolve())] + [str(p.resolve()) for p in stats["stems"].values()]


def run_setup(quality: str, model: str | None, models_dir: Path | None, emitter: Emitter) -> list[str]:
    """Download and verify the weights for ``quality`` (fast, best or all)."""
    models_dir = models_dir or default_models_dir()
    if model:
        if model not in MODELS:
            raise ToolError(f"unknown model {model!r}; choose one of {', '.join(MODELS)}", 2)
        specs = [MODELS[model]]
    else:
        if quality == "all":
            names = list(dict.fromkeys(QUALITY_MODELS.values()))
        elif quality in QUALITY_MODELS:
            names = [QUALITY_MODELS[quality]]
        else:
            raise ToolError(f"unknown quality {quality!r}; choose fast, best or all", 2)
        specs = [MODELS[n] for n in names]
    from .download import DownloadError

    total = sum(s.download_size for s in specs) or 1
    done = 0
    files: list[str] = []
    for spec in specs:
        bar = ProgressRange(emitter, done / total, (done + spec.download_size) / total)
        bar(0.0, f"Checking {spec.title} weights", force=True)
        try:
            paths = ensure_model(models_dir, spec, force_verify=True, progress=bar,
                                 log=lambda m, lvl="info": emitter.log(m, lvl))
        except DownloadError as exc:
            raise ToolError(str(exc), 4) from exc
        emitter.log(f"{spec.title}: {len(paths)} file(s) verified in {model_dir(models_dir, spec)} "
                    f"({spec.download_size / 1e6:.0f} MB); licence: {spec.licence}")
        files += [str(p.resolve()) for p in paths]
        done += spec.download_size
    emitter.progress(1.0, "Models ready", force=True)
    return files
