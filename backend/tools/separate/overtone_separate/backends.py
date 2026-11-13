"""Model back-ends: load a model on a device and separate a signal chunk by chunk.

Both back-ends share :func:`engine.run_overlap_add` and differ only in how a chunk is fed to
the model and weighted:

* BS-RoFormer follows ZFTurbo's MSST inference (the setup the published scores use): the
  song is reflect-padded by ``chunk - step`` at both ends, chunks of ``chunk_size`` samples
  every ``chunk_size / num_overlap``, linear 10 % cross-fades, float16 autocast on MPS.
* Demucs follows ``demucs.apply.apply_model`` with ``split=True, shifts=0``: chunks of the
  model's training segment with 25 % overlap and a triangular cross-fade; the input is
  standardised by the mix's mean and standard deviation like ``demucs.api.Separator`` does.
"""

from __future__ import annotations

import gc
import time
from collections.abc import Callable
from pathlib import Path

import numpy as np

from .engine import ChunkPlan, fade_window, run_overlap_add, triangle_window, virtual_slice
from .registry import ModelSpec

ChunkProgress = Callable[[int, int], None]
SinkFn = Callable[[np.ndarray], None]


class SeparationBackend:
    """Base class: ``load()``, then ``separate(x, sink, progress)``."""

    def __init__(self, spec: ModelSpec, files: list[Path], device, precision: str) -> None:
        self.spec = spec
        self.files = files
        self.device = device
        self.precision = precision  # "fp32" or "fp16"
        self.load_s = 0.0
        self.model = None
        # Health counters, reported in the logs: NaN/inf output samples that had to be zeroed,
        # and chunks recomputed in float32 because float16 produced such samples.
        self.nonfinite = 0
        self.fp32_retries = 0

    @property
    def sources(self) -> list[str]:
        return list(self.spec.sources)

    def load(self) -> None:
        raise NotImplementedError

    def plan(self, length: int) -> ChunkPlan:
        raise NotImplementedError

    def separate(self, x: np.ndarray, sink: SinkFn, progress: ChunkProgress | None = None) -> None:
        raise NotImplementedError

    def unload(self) -> None:
        import torch

        self.model = None
        gc.collect()
        if self.device.type == "mps":
            torch.mps.empty_cache()

    def _sync(self) -> None:
        import torch

        if self.device.type == "mps":
            torch.mps.synchronize()

    def _finite(self, y: np.ndarray) -> np.ndarray:
        """Zero NaN/inf samples (they would poison the overlap-add) and count them, so a
        broken chunk shows up as a warning instead of silently becoming a silent stretch."""
        bad = y.size - int(np.count_nonzero(np.isfinite(y)))
        if bad:
            self.nonfinite += bad
            np.nan_to_num(y, copy=False, nan=0.0, posinf=0.0, neginf=0.0)
        return y


# --------------------------------------------------------------------------- #
# BS-RoFormer
# --------------------------------------------------------------------------- #


class RoformerBackend(SeparationBackend):
    def __init__(self, spec: ModelSpec, files: list[Path], device, precision: str,
                 num_overlap: int | None = None, chunk_size: int | None = None) -> None:
        super().__init__(spec, files, device, precision)
        self.chunk = int(chunk_size or spec.inference["chunk_size"])
        self.num_overlap = int(num_overlap or spec.inference["num_overlap"])
        if self.num_overlap < 1:
            raise ValueError("--overlap must be at least 1")

    def load(self) -> None:
        import torch

        from .roformer import BSRoformer

        started = time.monotonic()
        ckpt = self.files[0]
        state = torch.load(str(ckpt), map_location="cpu", weights_only=True, mmap=True)
        if isinstance(state, dict) and "state_dict" in state and not torch.is_tensor(state.get("state_dict")):
            state = state["state_dict"]
        try:
            # Build on the meta device and adopt the (memory-mapped) checkpoint tensors directly,
            # instead of allocating and randomly initialising 700 MB of weights first.
            with torch.device("meta"):
                model = BSRoformer(**self.spec.config)
            model.load_state_dict(state, strict=True, assign=True)
        except (RuntimeError, ImportError, NotImplementedError):
            # Some torch builds route meta-tensor maths through optional modules; build normally.
            model = BSRoformer(**self.spec.config)
            model.load_state_dict(state, strict=True)
        model.eval()
        model.to(self.device)
        # One batched matmul per run of equal-width bands instead of 62 x stems small MLPs,
        # stored in the compute precision; the per-band modules are freed.
        model.fuse(torch.float16 if self.precision == "fp16" else torch.float32, drop_unfused=True)
        for name, t in list(model.named_parameters()) + list(model.named_buffers()):
            if t.device.type == "meta":
                raise RuntimeError(f"{name} was not initialised from the checkpoint")
        del state
        gc.collect()
        self.model = model
        self._sync()
        self.load_s = time.monotonic() - started

    def plan(self, length: int) -> ChunkPlan:
        chunk = self.chunk
        step = chunk // self.num_overlap
        border = chunk - step
        pad = border if (length > 2 * border and border > 0) else 0
        return ChunkPlan(length=length, chunk=chunk, step=step, pad_left=pad, pad_right=pad)

    def _infer(self, part: np.ndarray) -> np.ndarray:
        import torch

        with torch.inference_mode():
            t = torch.from_numpy(np.ascontiguousarray(part)).unsqueeze(0).to(self.device)
            use_fp16 = self.precision == "fp16"
            with torch.autocast(device_type=self.device.type, dtype=torch.float16, enabled=use_fp16):
                y = self.model(t)[0].float()
            if use_fp16 and not bool(torch.isfinite(y).all()):
                # float16 overflowed somewhere in this chunk (not seen on real music, but it
                # would zero a 13 s stretch): recompute just this chunk in float32.
                self.fp32_retries += 1
                y = self.model(t)[0].float()
            y = y.cpu().numpy()
        return self._finite(y)

    def separate(self, x: np.ndarray, sink: SinkFn, progress: ChunkProgress | None = None) -> None:
        plan = self.plan(x.shape[-1])
        chunk = plan.chunk

        def chunk_fn(start: int, seg: int) -> np.ndarray:
            part = virtual_slice(x, start, start + seg, plan.pad_left)
            if seg < chunk:
                mode = "reflect" if seg > chunk // 2 else "constant"
                part = np.pad(part, ((0, 0), (0, chunk - seg)), mode=mode)
            return self._infer(part)[..., :seg]

        # MSST cross-fades over a tenth of the chunk.  Without overlap (--overlap 1) there is
        # nothing to fade into, and a fade would leave zero-weight samples at chunk edges.
        fade = min(chunk // 10, chunk - plan.step)
        run_overlap_add(plan, len(self.sources), x.shape[0], chunk_fn, fade_window(chunk, fade), sink, progress)


# --------------------------------------------------------------------------- #
# Demucs (htdemucs, htdemucs_6s, htdemucs_ft)
# --------------------------------------------------------------------------- #


class DemucsBackend(SeparationBackend):
    def __init__(self, spec: ModelSpec, files: list[Path], device, precision: str,
                 overlap: float | None = None) -> None:
        super().__init__(spec, files, device, precision)
        self.overlap = float(overlap if overlap is not None else spec.inference.get("overlap", 0.25))
        if not 0.0 <= self.overlap < 1.0:
            raise ValueError("--overlap for Demucs is a fraction in [0, 1)")
        self.segment_samples = 0

    def load(self) -> None:
        from demucs.apply import BagOfModels
        from demucs.states import load_model

        started = time.monotonic()
        # Demucs checkpoints pickle the model class and its arguments, so they cannot be
        # loaded with weights_only; the files are pinned by SHA-256 before we get here.
        models = [load_model(str(p)) for p in self.files]
        weights = self.spec.inference.get("bag_weights")
        if len(models) > 1:
            model = BagOfModels(models, weights)
        else:
            model = models[0]
        names = [s for s in model.sources]
        if tuple(names) != tuple(self.spec.sources):
            raise RuntimeError(f"model sources {names} do not match the registry {list(self.spec.sources)}")
        if model.samplerate != 44100 or model.audio_channels != 2:
            raise RuntimeError("Demucs model must be 44.1 kHz stereo")
        model.eval()
        if self.device.type == "mps":
            from .mps_fixes import patch_long_conv1d

            patch_long_conv1d(model)  # MPS Conv1d is wrong on inputs >= 65,536 samples
        model.to(self.device)
        # Segment lengths are Fractions (7.8 s = 39/5); compute the sample count exactly, as
        # apply_model does.  A bag runs every model on the same chunks: use the shortest.
        members = model.models if isinstance(model, BagOfModels) else [model]
        segment = min(m.segment for m in members)
        self.segment_samples = int(segment * model.samplerate)
        self.model = model
        self._sync()
        self.load_s = time.monotonic() - started

    def plan(self, length: int) -> ChunkPlan:
        seg = self.segment_samples
        stride = max(1, int((1.0 - self.overlap) * seg))
        return ChunkPlan(length=length, chunk=seg, step=stride)

    def separate(self, x: np.ndarray, sink: SinkFn, progress: ChunkProgress | None = None) -> None:
        import torch
        from demucs.apply import TensorChunk, apply_model

        # Standardise like `demucs.api.Separator`: by the mono mix's mean and std.  Demucs adds
        # the mean back to every source; we add mean / sources so the stems still sum to the
        # mix's DC level (the mean of real recordings is ~0 either way).  One extra copy of the
        # song, no other full-length temporaries (long songs).
        mean, std = mono_stats(x)
        std += 1e-8
        dc = mean / len(self.sources)
        standardised = np.empty_like(x, dtype=np.float32)
        np.subtract(x, mean, out=standardised)
        standardised *= np.float32(1.0 / std)
        xs = torch.from_numpy(standardised).unsqueeze(0)  # (1, ch, n), stays on the CPU
        plan = self.plan(x.shape[-1])

        def chunk_fn(start: int, seg: int) -> np.ndarray:
            with torch.inference_mode():
                chunk = TensorChunk(xs, start, plan.chunk)
                y = apply_model(self.model, chunk, shifts=0, split=False, device=self.device)
                y = y[0].float().cpu().numpy() * std + dc
            if y.shape[-1] != seg:
                raise RuntimeError(f"Demucs returned {y.shape[-1]} samples for a {seg}-sample chunk")
            return self._finite(y)

        run_overlap_add(plan, len(self.sources), x.shape[0], chunk_fn, triangle_window(plan.chunk), sink, progress)


def mono_stats(x: np.ndarray, block: int = 1 << 20) -> tuple[float, float]:
    """Mean and (population) standard deviation of the channel-averaged signal, accumulated in
    float64 block by block instead of materialising the mono mix."""
    n = x.shape[-1]
    total = 0.0
    total_sq = 0.0
    for a in range(0, n, block):
        mono = x[:, a:a + block].mean(axis=0, dtype=np.float64)
        total += float(mono.sum())
        total_sq += float(np.dot(mono, mono))
    mean = total / n
    return mean, max(total_sq / n - mean * mean, 0.0) ** 0.5


def make_backend(spec: ModelSpec, files: list[Path], device, precision: str, overlap: float | None = None,
                 chunk_size: int | None = None) -> SeparationBackend:
    if spec.arch == "bs_roformer":
        return RoformerBackend(spec, files, device, precision,
                               num_overlap=int(overlap) if overlap is not None else None, chunk_size=chunk_size)
    if spec.arch == "demucs":
        return DemucsBackend(spec, files, device, precision, overlap=overlap)
    raise ValueError(f"unsupported architecture {spec.arch}")
