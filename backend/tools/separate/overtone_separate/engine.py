"""Device selection and the streaming overlap-add chunk runner shared by all models.

The runner walks the (optionally padded) signal in overlapping chunks, asks the model for
each chunk, accumulates the weighted predictions in a buffer of one chunk length, and hands
every stretch of output to a sink as soon as no later chunk can touch it.  Memory therefore
stays at a few chunks no matter how long the song is, and the sink can write the stems to
disk while separation continues.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

import numpy as np

ChunkFn = Callable[[int, int], np.ndarray]  # (virtual start, valid length) -> (sources, ch, valid length)
WindowFn = Callable[[int, bool, bool], np.ndarray]  # (valid length, first, last) -> weights (valid length,)
SinkFn = Callable[[np.ndarray], None]  # receives finished output, (sources, ch, n), in order
ProgressFn = Callable[[int, int], None]  # (chunks done, total chunks)


class DeviceError(RuntimeError):
    """The requested compute device is not usable."""


def pick_device(requested: str):
    """``auto`` -> MPS when PyTorch can use the Apple GPU, else CPU."""
    import torch

    requested = (requested or "auto").lower()
    if requested == "cpu":
        return torch.device("cpu")
    mps_ok = bool(torch.backends.mps.is_available())
    if requested == "mps":
        if not mps_ok:
            reason = "this PyTorch build has no MPS support" if not torch.backends.mps.is_built() else \
                "the Apple GPU (MPS) is not available on this machine"
            raise DeviceError(f"--device mps was requested but {reason}")
        return torch.device("mps")
    if requested != "auto":
        raise DeviceError(f"unknown device {requested!r} (use auto, mps or cpu)")
    return torch.device("mps") if mps_ok else torch.device("cpu")


@dataclass(frozen=True)
class ChunkPlan:
    """How a signal of ``length`` samples is cut into model calls.

    Chunk ``k`` starts at virtual position ``k * step`` of the padded signal (``pad_left`` +
    ``length`` + ``pad_right`` samples) and covers ``min(chunk, padded_len - start)`` of it.
    """

    length: int
    chunk: int
    step: int
    pad_left: int = 0
    pad_right: int = 0

    def __post_init__(self) -> None:
        if self.chunk <= 0 or self.step <= 0 or self.step > self.chunk:
            raise ValueError(f"invalid chunking: chunk={self.chunk}, step={self.step}")
        if self.length <= 0:
            raise ValueError("cannot separate an empty signal")

    @property
    def padded_length(self) -> int:
        return self.pad_left + self.length + self.pad_right

    @property
    def starts(self) -> range:
        return range(0, self.padded_length, self.step)

    @property
    def num_chunks(self) -> int:
        return len(self.starts)


def run_overlap_add(plan: ChunkPlan, num_sources: int, channels: int, chunk_fn: ChunkFn, window_fn: WindowFn,
                    sink: SinkFn, progress: ProgressFn | None = None) -> int:
    """Run every chunk of ``plan`` and stream ``plan.length`` finished samples to ``sink``.

    Output sample ``i`` is ``sum_k w_k(i) * y_k(i) / sum_k w_k(i)`` over the chunks that cover
    it.  Returns the number of samples delivered (always ``plan.length``).
    """
    chunk, step = plan.chunk, plan.step
    acc = np.zeros((num_sources, channels, chunk), dtype=np.float32)
    weight = np.zeros(chunk, dtype=np.float32)
    starts = list(plan.starts)
    padded_len = plan.padded_length
    delivered = 0  # in original-signal samples

    def emit(v_from: int, v_to: int, block: np.ndarray, wsum: np.ndarray) -> None:
        """Deliver virtual range [v_from, v_to) (buffer-relative data in block/wsum)."""
        nonlocal delivered
        lo = max(v_from, plan.pad_left)
        hi = min(v_to, plan.pad_left + plan.length)
        if hi <= lo:
            return
        a, b = lo - v_from, hi - v_from
        w = np.maximum(wsum[a:b], 1e-8)
        out = block[..., a:b] / w
        sink(np.ascontiguousarray(out, dtype=np.float32))
        delivered += hi - lo

    for k, start in enumerate(starts):
        seg = min(chunk, padded_len - start)
        first = k == 0
        last = k == len(starts) - 1
        y = chunk_fn(start, seg)
        if y.shape != (num_sources, channels, seg):
            raise RuntimeError(f"model returned {y.shape}, expected {(num_sources, channels, seg)}")
        w = window_fn(seg, first, last).astype(np.float32, copy=False)
        acc[..., :seg] += y * w
        weight[:seg] += w
        if last:
            emit(start, start + seg, acc, weight)
        else:
            # [start, start + step) is final: every later chunk starts at start + step or later.
            emit(start, start + step, acc, weight)
            keep = chunk - step
            acc[..., :keep] = acc[..., step:]
            acc[..., keep:] = 0.0
            weight[:keep] = weight[step:]
            weight[keep:] = 0.0
        if progress is not None:
            progress(k + 1, len(starts))
    if delivered != plan.length:  # pragma: no cover - guarded by construction
        raise RuntimeError(f"overlap-add delivered {delivered} of {plan.length} samples")
    return delivered


# --------------------------------------------------------------------------- #
# Windows
# --------------------------------------------------------------------------- #


def fade_window(chunk: int, fade: int) -> Callable[[int, bool, bool], np.ndarray]:
    """MSST's window: linear fade-in/out of ``fade`` samples, flat elsewhere; the first chunk
    has no fade-in and the last chunk no fade-out."""
    base = np.ones(chunk, dtype=np.float32)
    if fade > 0:
        base[:fade] = np.linspace(0.0, 1.0, fade, dtype=np.float32)
        base[-fade:] = np.linspace(1.0, 0.0, fade, dtype=np.float32)

    def window(seg: int, first: bool, last: bool) -> np.ndarray:
        if not (first or last) or fade <= 0:
            return base[:seg]
        w = base.copy()
        if first:
            w[:fade] = 1.0
        if last:
            w[-fade:] = 1.0
        return w[:seg]

    return window


def triangle_window(chunk: int, power: float = 1.0) -> Callable[[int, bool, bool], np.ndarray]:
    """Demucs' window: a triangle peaking mid-chunk (never zero), raised to ``power``."""
    half = chunk // 2
    w = np.concatenate([np.arange(1, half + 1), np.arange(chunk - half, 0, -1)]).astype(np.float32)
    w = (w / w.max()) ** power

    def window(seg: int, first: bool, last: bool) -> np.ndarray:
        return w[:seg]

    return window


# --------------------------------------------------------------------------- #
# Padding helpers
# --------------------------------------------------------------------------- #


def reflect_index(idx: np.ndarray, length: int) -> np.ndarray:
    """Map indices outside [0, length) back inside by mirror reflection (numpy/torch 'reflect')."""
    if length == 1:
        return np.zeros_like(idx)
    period = 2 * (length - 1)
    idx = np.mod(idx, period)
    return np.where(idx >= length, period - idx, idx)


def virtual_slice(x: np.ndarray, v_start: int, v_end: int, pad_left: int) -> np.ndarray:
    """Samples [v_start, v_end) of ``x`` reflect-padded by ``pad_left`` on the left (and as
    much as needed on the right)."""
    length = x.shape[-1]
    lo, hi = v_start - pad_left, v_end - pad_left
    if lo >= 0 and hi <= length:
        return x[..., lo:hi]
    return x[..., reflect_index(np.arange(lo, hi), length)]
