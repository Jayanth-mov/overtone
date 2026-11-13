"""Command line: ``python -m overtone_rhythm <setup|beats|sections> --out DIR [options]``.

Follows the tool contract in docs/spec.md §3.2: stdout carries JSON Lines events only, the last
line is ``result`` (exit 0) or ``error`` (exit 1, or 2 for bad arguments), stderr is free-form.
Result files are written atomically into ``--out`` and match ``BeatsFile`` / ``SectionsFile``
in ``backend/overtone/schema.py``.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
import traceback
from pathlib import Path
from typing import Callable

from . import TOOL_NAME, __version__
from .audio import AudioError
from .models import CHECKPOINTS, QUALITY_CHECKPOINT, ModelError
from .protocol import Emitter, claim_stdout

SECTIONS_MODEL = "Laplacian segmentation"


class UsageError(Exception):
    """Bad command-line arguments."""


class InputError(Exception):
    """An input file exists but is not usable (e.g. a malformed beats.json)."""


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # report through the protocol instead of exiting
        raise UsageError(message)


def build_parser() -> argparse.ArgumentParser:
    parser = _Parser(prog="python -m overtone_rhythm",
                     description="Overtone rhythm tool: beats/downbeats (Beat This!) and song sections.")
    parser.add_argument("--version", action="version", version=f"overtone-rhythm {__version__}")
    sub = parser.add_subparsers(dest="command", required=True, parser_class=_Parser)

    def common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--out", required=True, help="output folder (created if missing)")
        p.add_argument("--device", choices=["auto", "mps", "cpu"], default="auto",
                       help="where the beat model runs (default: auto = MPS when available)")
        p.add_argument("--models-dir", default=None, help="model folder (default: $OVERTONE_MODELS_DIR)")

    p = sub.add_parser("setup", help="download and verify the Beat This! checkpoint")
    common(p)
    p.add_argument("--quality", choices=["best", "fast"], default="best",
                   help="best = final0 (78 MB), fast = small0 (8 MB)")

    p = sub.add_parser("beats", help="detect beats and downbeats -> beats.json")
    common(p)
    p.add_argument("--input", required=True, help="audio file (audio.wav)")
    p.add_argument("--quality", choices=["best", "fast"], default="best",
                   help="model size: best = final0, fast = small0 (default: best)")

    p = sub.add_parser("sections", help="segment the song into sections -> sections.json")
    common(p)
    p.add_argument("--input", required=True, help="audio file (audio.wav)")
    p.add_argument("--beats", required=True, help="beats.json from the beats command")
    return parser


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #


def write_json(path: Path, doc: dict) -> Path:
    """Write ``doc`` atomically (temp file + rename in the same folder); strict JSON (no NaN)."""
    text = json.dumps(doc, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(text)
        fh.write("\n")
    os.replace(tmp, path)
    return path


def tool_info(model: str, device: str, started: float) -> dict:
    return {"name": TOOL_NAME, "version": __version__, "model": model, "device": device,
            "elapsed_s": round(time.monotonic() - started, 3)}


def read_beats(path: str) -> tuple[list[float], list[float]]:
    """Beat and downbeat times from a beats.json (validated loosely but safely)."""
    p = Path(path)
    if not p.is_file():
        raise InputError(f"beats file not found: {p}")
    try:
        doc = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise InputError(f"{p.name} is not valid JSON ({exc})") from exc
    if not isinstance(doc, dict) or not isinstance(doc.get("beats"), list):
        raise InputError(f"{p.name} has no 'beats' list")

    def times(key: str) -> list[float]:
        raw = doc.get(key) or []
        if not isinstance(raw, list):
            raise InputError(f"{p.name}: '{key}' must be a list of seconds")
        out = []
        for x in raw:
            if isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x):
                raise InputError(f"{p.name}: '{key}' contains a non-numeric value ({x!r})")
            out.append(float(x))
        return sorted(out)

    return times("beats"), times("downbeats")


def _load_checked(path: Path, name: str, device: str):
    """Load a checkpoint onto ``device``. ``beats`` only checks the file size up front (hashing
    81 MB on every run is wasteful), so when loading fails the SHA-256 decides: a damaged file is
    a ModelError with the fix, anything else (e.g. a device problem) is re-raised as is."""
    from . import beats
    from .models import verify

    try:
        return beats.load_model(str(path), device)
    except Exception:
        problem = verify(path, CHECKPOINTS[name], full=True)
        if problem is not None:
            raise ModelError(f"{CHECKPOINTS[name].label} at {path} is damaged ({problem}); "
                             "run scripts/setup.sh to download it again") from None
        raise


def _resolve_checkpoint(models_dir: Path, quality: str, em: Emitter, report) -> tuple[Path, str]:
    """The checkpoint for ``quality``; falls back to the other size when offline."""
    from .models import checkpoint_path, ensure, verify

    name = QUALITY_CHECKPOINT[quality]
    try:
        return ensure(models_dir, name, full_verify=False, on_progress=report), name
    except ModelError as exc:
        other = next(n for q, n in QUALITY_CHECKPOINT.items() if q != quality)
        alt = checkpoint_path(models_dir, CHECKPOINTS[other])
        if verify(alt, CHECKPOINTS[other], full=False) is None:
            em.log(f"{exc} Using {CHECKPOINTS[other].label} instead.", "warning")
            return alt, other
        raise


# --------------------------------------------------------------------------- #
# Commands
# --------------------------------------------------------------------------- #


def cmd_setup(args: argparse.Namespace, em: Emitter, out: Path, started: float) -> list[Path]:
    import numpy as np

    from . import beats
    from .models import ensure, resolve_models_dir

    models_dir = resolve_models_dir(args.models_dir)
    name = QUALITY_CHECKPOINT[args.quality]
    ckpt = CHECKPOINTS[name]
    em.progress(0.0, f"Checking {ckpt.label}")
    path = ensure(models_dir, name, full_verify=True, on_progress=em.span(0.0, 0.8))
    em.log(f"{ckpt.label}: {path} ({ckpt.size / 1e6:.1f} MB, SHA-256 verified)")

    # Smoke test: load the weights and run two seconds of noise through the model.
    device, note = beats.choose_device(args.device)
    if note:
        em.log(note, "warning")
    em.progress(0.85, f"Test-loading the model on {device}")
    noise = (np.random.default_rng(0).standard_normal(2 * 22050) * 0.1).astype(np.float32)
    try:
        model = beats.load_model(str(path), device)
        beats.activations(model, noise, 22050, device)
    except Exception as exc:  # noqa: BLE001 - MPS problems must not fail setup when the CPU works
        if device == "cpu":
            raise
        em.log(f"the model failed on {device} ({exc}); it will run on the CPU", "warning")
        model = beats.load_model(str(path), "cpu")
        beats.activations(model, noise, 22050, "cpu")
        device = "cpu"
    em.progress(1.0, f"{ckpt.label} ready ({device})")
    return [path]


def cmd_beats(args: argparse.Namespace, em: Emitter, out: Path, started: float) -> list[Path]:
    from . import audio, beats
    from .models import resolve_models_dir

    em.progress(0.0, "Loading audio")
    sound = audio.load(args.input)
    em.log(f"input {Path(args.input).name}: {sound.duration_s:.2f} s, {sound.source_sr} Hz, "
           f"{sound.channels} channel(s)")
    models_dir = resolve_models_dir(args.models_dir)
    path, name = _resolve_checkpoint(models_dir, args.quality, em, em.span(0.05, 0.25))
    label = CHECKPOINTS[name].label
    device, note = beats.choose_device(args.device)
    if note:
        em.log(note, "warning")

    def run_on(dev: str):
        em.progress(0.3, f"Loading {label} ({dev})")
        model = _load_checked(path, name, dev)
        return beats.activations(model, sound.samples, sound.sr, dev, em.span(0.3, 0.9))

    try:
        b, d = run_on(device)
    except (RuntimeError, FloatingPointError) as exc:
        if device == "cpu":
            raise
        # Unsupported Metal ops or an MPS out-of-memory: the CPU always works, just slower.
        em.log(f"beat tracking failed on {device} ({exc}); retrying on the CPU", "warning")
        device = "cpu"
        b, d = run_on(device)

    em.progress(0.92, "Picking beats and downbeats")
    track = beats.track(b, d, sound.duration_s)
    em.log(beats.summary(track, sound.duration_s))
    if track.orphan_downbeats:
        em.log(f"{track.orphan_downbeats} downbeat detection(s) had no beat nearby and were ignored")
    if track.merged_downbeats:
        em.log(f"{track.merged_downbeats} downbeat(s) on the beat right after another downbeat were dropped "
               "(the stronger of the two was kept)")
    beat_list = track.beats.tolist()
    downbeat_list = [beat_list[i] for i in track.downbeat_index.tolist()]  # exact copies: a subset
    doc = {"tool": tool_info(label, device, started), "beats": beat_list, "downbeats": downbeat_list}
    return [write_json(out / "beats.json", doc)]


def cmd_sections(args: argparse.Namespace, em: Emitter, out: Path, started: float) -> list[Path]:
    from . import audio, sections

    em.progress(0.0, "Reading the beat grid")
    beat_times, downbeat_times = read_beats(args.beats)
    em.progress(0.02, "Loading audio")
    sound = audio.load(args.input)
    result = sections.analyze(sound.samples, sound.duration_s, beat_times, downbeat_times, em.span(0.05, 0.98))
    for note in result.notes:
        em.log(note)
    spans = result.spans
    # Contract: contiguous, covering [0, duration], every section non-empty. A violation is a bug
    # in this tool; report it rather than write a file the job runner would reject anyway.
    problems = sections.contract_problems(spans, sound.duration_s)
    if problems:
        raise RuntimeError("internal error, sections break the contract: " + "; ".join(problems[:3]))
    letters = sorted({s.label for s in spans})
    em.log(f"{len(spans)} sections, {len(letters)} distinct ({', '.join(letters)}); "
           f"{result.split_repeats} back-to-back repeat(s) split: "
           + " ".join(f"{s.label}@{s.start:.1f}" for s in spans))
    doc = {"tool": tool_info(SECTIONS_MODEL, "cpu", started),
           "sections": [{"start": s.start, "end": s.end, "label": s.label} for s in spans]}
    return [write_json(out / "sections.json", doc)]


COMMANDS: dict[str, Callable[[argparse.Namespace, Emitter, Path, float], list[Path]]] = {
    "setup": cmd_setup,
    "beats": cmd_beats,
    "sections": cmd_sections,
}


def main(argv: list[str] | None = None, stream=None) -> int:
    em = Emitter(stream)
    started = time.monotonic()
    try:
        args = build_parser().parse_args(argv)
    except UsageError as exc:
        em.error(f"usage error: {exc}")
        return 2
    try:
        out = Path(args.out).expanduser().resolve()
        out.mkdir(parents=True, exist_ok=True)
        files = COMMANDS[args.command](args, em, out, started)
    except (AudioError, ModelError, InputError) as exc:
        em.error(str(exc))
        return 1
    except KeyboardInterrupt:
        em.error("interrupted")
        return 130
    except Exception as exc:  # noqa: BLE001 - every failure must become an error event
        traceback.print_exc(file=sys.stderr)
        em.error(f"{type(exc).__name__}: {exc}")
        return 1
    em.result(files)
    return 0


if __name__ == "__main__":
    # Route checkpoint downloads that bypass our loader (torch.hub) into the models folder too.
    if "OVERTONE_MODELS_DIR" in os.environ:
        os.environ.setdefault("TORCH_HOME", str(Path(os.environ["OVERTONE_MODELS_DIR"]) / "torch"))
    stream = claim_stdout()
    try:
        code = main(stream=stream)
    finally:
        stream.flush()
    sys.exit(code)
