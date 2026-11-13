"""Beats and downbeats with Beat This! (Foscarin, Schlüter & Widmer, ISMIR 2024).

Pipeline:

1. **Activations.** Beat This! turns a 22.05 kHz log-mel spectrogram (50 frames per second)
   into beat and downbeat logits. Long songs are processed in 30 s chunks exactly as the
   reference implementation does (``split_predict_aggregate``), one chunk at a time so
   progress can be reported.
2. **Peaks.** Like the reference "minimal" postprocessing, a beat is a local maximum of the
   beat logits within ±3 frames (±60 ms) whose probability exceeds 0.5; adjacent equal maxima
   are merged. Each peak is then refined below the 20 ms frame grid by fitting a parabola to the
   three logits around it, which removes most of the frame quantization from beat times and
   inter-beat intervals (and so from the tempo).
3. **Downbeats.** Downbeat peaks are found the same way and attached to the nearest beat
   (Beat This! does the same). Downbeats are stored as *indices into the beat list* and written
   out as copies of those beat times, so ``downbeats ⊂ beats`` holds exactly. A downbeat
   detected on a beat right next to another downbeat (an impossible one-beat bar) loses to its
   stronger neighbour.

No grid is imposed: the score builder cleans, extends and quantizes (spec §6); this tool only
reports what the model heard, in seconds.
"""

from __future__ import annotations

import math
from collections import Counter
from dataclasses import dataclass, field

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

from .protocol import Reporter

FPS = 50  # Beat This! frame rate (hop 441 at 22.05 kHz)
HOP = 441  # samples per frame at 22.05 kHz
CHUNK_FRAMES = 1500  # 30 s chunks, the model's training length
BORDER_FRAMES = 6  # frames discarded at chunk edges (reference value)
PEAK_HALF_WIDTH = 3  # local-maximum window: ±3 frames = ±60 ms (reference value)
TIME_DECIMALS = 4  # output resolution: 0.1 ms
# The spectrogram is centred (reflect padding of n_fft/2 = 512 samples), which needs more input
# than that; shorter signals are zero-padded to one second and the extra frames dropped again.
MIN_SAMPLES = 22050


@dataclass
class BeatTrack:
    beats: np.ndarray  # seconds, strictly increasing, rounded to TIME_DECIMALS
    downbeat_index: np.ndarray  # indices into ``beats``
    beat_strength: np.ndarray = field(default_factory=lambda: np.zeros(0))  # peak beat probability
    downbeat_strength: np.ndarray = field(default_factory=lambda: np.zeros(0))  # downbeat prob. at each beat
    orphan_downbeats: int = 0  # downbeat peaks with no beat close enough to carry them
    merged_downbeats: int = 0  # downbeats dropped because they made a one-beat bar

    @property
    def downbeats(self) -> np.ndarray:
        return self.beats[self.downbeat_index]

    def tempo_bpm(self) -> float | None:
        """Median beat rate; None with fewer than two beats."""
        if len(self.beats) < 2:
            return None
        return 60.0 / float(np.median(np.diff(self.beats)))

    def beats_per_bar(self) -> tuple[int | None, float]:
        """Most common number of beats between consecutive downbeats, and its share of bars."""
        gaps = np.diff(self.downbeat_index)
        if len(gaps) == 0:
            return None, 0.0
        counts = Counter(int(g) for g in gaps)
        n, c = counts.most_common(1)[0]
        return n, c / len(gaps)


# --------------------------------------------------------------------------- #
# Device and model
# --------------------------------------------------------------------------- #


def choose_device(requested: str) -> tuple[str, str | None]:
    """Resolve ``auto|mps|cpu`` to an available device; returns (device, note)."""
    import torch

    mps_ok = bool(getattr(torch.backends, "mps", None)) and torch.backends.mps.is_available()
    if requested == "cpu":
        return "cpu", None
    if requested == "mps":
        if mps_ok:
            return "mps", None
        return "cpu", "MPS is not available on this machine; using the CPU"
    # auto: measured on an M4, MPS runs a 4-minute song ~3x faster than the CPU (1.8 s vs 5.6 s).
    return ("mps", None) if mps_ok else ("cpu", None)


def load_model(checkpoint: str, device: str):
    """Load a Beat This! checkpoint (a local file) onto ``device`` in eval mode."""
    from beat_this.inference import load_model as _load

    return _load(str(checkpoint), device)


def activations(model, samples: np.ndarray, sr: int, device: str,
                report: Reporter | None = None) -> tuple[np.ndarray, np.ndarray]:
    """Frame-wise beat and downbeat logits (50 fps) for a mono signal at 22.05 kHz.

    Returns exactly ``1 + len(samples) // 441`` frames (frame i is centred on i / 50 s), also for
    signals shorter than the spectrogram window, which are zero-padded internally.
    """
    import torch
    from beat_this.inference import split_piece, split_predict_aggregate
    from beat_this.preprocessing import LogMelSpect

    if sr != 22050:
        raise ValueError("Beat This! expects 22.05 kHz audio")
    # Frames that describe the real signal (centred frames: 1 + n // hop); padding below adds
    # frames of silence after them, which are cut off again so no beat can land in the padding.
    n_frames = 1 + len(samples) // HOP
    if len(samples) < MIN_SAMPLES:
        samples = np.concatenate([np.asarray(samples, dtype=np.float32),
                                  np.zeros(MIN_SAMPLES - len(samples), dtype=np.float32)])
    dev = torch.device(device)
    with torch.inference_mode():
        spect = LogMelSpect(device=dev)(torch.as_tensor(samples, dtype=torch.float32, device=dev))
        n_chunks = len(split_piece(spect, CHUNK_FRAMES, border_size=BORDER_FRAMES, avoid_short_end=True)[1])

        class _Counting(torch.nn.Module):
            """Wraps the model to report progress once per 30 s chunk."""

            def __init__(self, inner: torch.nn.Module) -> None:
                super().__init__()
                self.inner = inner
                self.done = 0

            def forward(self, x):  # noqa: D401 - torch API
                out = self.inner(x)
                self.done += 1
                if dev.type == "mps":
                    torch.mps.synchronize()  # make progress reflect finished work
                if report is not None:
                    report(self.done / n_chunks, f"Tracking beats (chunk {self.done}/{n_chunks})")
                return out

        pred = split_predict_aggregate(spect=spect, chunk_size=CHUNK_FRAMES, border_size=BORDER_FRAMES,
                                       overlap_mode="keep_first", model=_Counting(model))
        beat = pred["beat"].float().cpu().numpy().astype(np.float64)[:n_frames]
        downbeat = pred["downbeat"].float().cpu().numpy().astype(np.float64)[:n_frames]
    if not (np.isfinite(beat).all() and np.isfinite(downbeat).all()):
        raise FloatingPointError("the beat model produced non-finite activations")
    return beat, downbeat


# --------------------------------------------------------------------------- #
# Postprocessing (pure numpy; unit-tested on synthetic activations)
# --------------------------------------------------------------------------- #


def local_maxima(x: np.ndarray, half_width: int = PEAK_HALF_WIDTH) -> np.ndarray:
    """Boolean mask: x[i] equals the maximum of x[i - half_width : i + half_width + 1]."""
    if len(x) == 0:
        return np.zeros(0, dtype=bool)
    padded = np.pad(x, half_width, mode="constant", constant_values=-np.inf)
    return x >= sliding_window_view(padded, 2 * half_width + 1).max(axis=1)


def parabolic_offset(x: np.ndarray, i: int) -> float:
    """Sub-frame offset (-0.5..0.5) of the maximum near integer peak ``i``."""
    if i <= 0 or i >= len(x) - 1:
        return 0.0
    a, b, c = x[i - 1], x[i], x[i + 1]
    denom = a - 2.0 * b + c
    if not denom < 0.0:  # flat or not a maximum
        return 0.0
    return float(np.clip(0.5 * (a - c) / denom, -0.5, 0.5))


def pick_peaks(logits: np.ndarray, threshold: float = 0.0, half_width: int = PEAK_HALF_WIDTH,
               refine: bool = True) -> np.ndarray:
    """Peak positions in (fractional) frames.

    Local maxima within ±``half_width`` frames whose logit exceeds ``threshold`` (0 = p 0.5).
    Runs of adjacent maxima (plateaus) collapse to their mean position, as in the reference
    postprocessor; isolated maxima are refined with :func:`parabolic_offset`.
    """
    mask = local_maxima(logits, half_width) & (logits > threshold)
    idx = np.flatnonzero(mask)
    if len(idx) == 0:
        return np.zeros(0)
    groups = np.split(idx, np.flatnonzero(np.diff(idx) > 1) + 1)
    out = np.empty(len(groups))
    for k, g in enumerate(groups):
        if len(g) == 1:
            out[k] = g[0] + (parabolic_offset(logits, int(g[0])) if refine else 0.0)
        else:
            out[k] = float(np.mean(g))
    return out


def _sigmoid(x: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-np.clip(x, -60.0, 60.0)))


def _strength_at(logits: np.ndarray, frames: np.ndarray, radius: int = 2) -> np.ndarray:
    """Max probability within ±radius frames of each (fractional) frame position."""
    if len(frames) == 0:
        return np.zeros(0)
    n = len(logits)
    out = np.empty(len(frames))
    for k, f in enumerate(frames):
        c = int(round(f))
        lo, hi = max(0, c - radius), min(n, c + radius + 1)
        out[k] = _sigmoid(np.max(logits[lo:hi])) if hi > lo else 0.0
    return out


def track(beat_logits: np.ndarray, downbeat_logits: np.ndarray, duration_s: float,
          fps: float = FPS, refine: bool = True) -> BeatTrack:
    """Turn frame-wise logits into beat times and downbeat indices."""
    beat_frames = pick_peaks(beat_logits, refine=refine)
    beats = np.round(np.clip(beat_frames / fps, 0.0, max(duration_s, 0.0)), TIME_DECIMALS)
    # Rounding or clipping can only merge peaks that were already < 0.1 ms apart; keep one.
    keep = np.concatenate([[True], np.diff(beats) > 0]) if len(beats) else np.zeros(0, dtype=bool)
    beats, beat_frames = beats[keep], beat_frames[keep]
    beat_strength = _strength_at(beat_logits, beat_frames)
    if len(beats) == 0:
        return BeatTrack(beats=beats, downbeat_index=np.zeros(0, dtype=int), beat_strength=beat_strength,
                         downbeat_strength=np.zeros(0))

    db_strength = _strength_at(downbeat_logits, beat_frames)
    db_times = pick_peaks(downbeat_logits, refine=refine) / fps
    ibi = np.diff(beats)
    chosen: dict[int, float] = {}
    orphans = merged = 0
    for t in db_times:
        j = int(np.argmin(np.abs(beats - t)))
        # Local beat period around beat j (one-sided at the ends).
        neighbours = [ibi[j - 1]] if j > 0 else []
        if j < len(ibi):
            neighbours.append(ibi[j])
        period = float(np.mean(neighbours)) if neighbours else 0.5
        if abs(beats[j] - t) <= max(0.1, 0.5 * period):
            chosen[j] = max(chosen.get(j, 0.0), db_strength[j])
        else:
            orphans += 1  # a downbeat far from every beat: no beat to put it on
    idx = sorted(chosen)
    # A bar cannot be one beat long: of two downbeats on adjacent beats keep the stronger.
    cleaned: list[int] = []
    for j in idx:
        if cleaned and j - cleaned[-1] == 1:
            merged += 1
            if chosen[j] > chosen[cleaned[-1]]:
                cleaned[-1] = j
            continue
        cleaned.append(j)
    return BeatTrack(beats=beats, downbeat_index=np.asarray(cleaned, dtype=int), beat_strength=beat_strength,
                     downbeat_strength=db_strength, orphan_downbeats=orphans, merged_downbeats=merged)


def summary(track_: BeatTrack, duration_s: float) -> str:
    """One human-readable line for the log."""
    n = len(track_.beats)
    if n == 0:
        return "No beats detected (silence or no steady pulse)."
    tempo = track_.tempo_bpm()
    meter, share = track_.beats_per_bar()
    parts = [f"{n} beats", f"{len(track_.downbeat_index)} downbeats"]
    if tempo is not None and math.isfinite(tempo):
        parts.append(f"median tempo {tempo:.1f} BPM")
    if meter is not None:
        parts.append(f"{meter} beats per bar in {share:.0%} of bars")
    parts.append(f"first beat {track_.beats[0]:.2f} s, last {track_.beats[-1]:.2f} s of {duration_s:.2f} s")
    return "; ".join(parts)
