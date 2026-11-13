"""Audio input: read a file, mix it to mono and resample it.

Inputs are normally the pipeline's own WAV files (44.1 kHz stereo PCM16), but anything
libsndfile reads works (WAV, FLAC, AIFF, OGG, MP3), which the tests and evaluations use.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np


class AudioError(Exception):
    """The input audio is missing, unreadable or unusable."""


@dataclass
class Audio:
    samples: np.ndarray  # float32 mono, -1..1
    sample_rate: int
    source_rate: int  # the file's own sample rate
    source_frames: int  # the file's own length in samples

    @property
    def duration_s(self) -> float:
        return self.source_frames / self.source_rate if self.source_rate else 0.0


def load_mono(path: str | Path, sample_rate: int) -> Audio:
    """Read ``path``, average its channels and resample to ``sample_rate`` (float32)."""
    import soundfile as sf

    p = Path(path)
    if not p.is_file():
        raise AudioError(f"Input audio not found: {p}")
    try:
        data, rate = sf.read(str(p), dtype="float32", always_2d=True)
    except Exception as exc:  # soundfile raises LibsndfileError, RuntimeError, TypeError...
        raise AudioError(f"Cannot read audio file {p.name}: {exc}") from exc
    if data.shape[0] == 0 or data.shape[1] == 0:
        raise AudioError(f"Audio file {p.name} is empty")
    mono = data.mean(axis=1, dtype=np.float32) if data.shape[1] > 1 else data[:, 0]
    if not np.isfinite(mono).all():
        raise AudioError(f"Audio file {p.name} contains NaN or infinite samples")
    frames = int(data.shape[0])
    if rate != sample_rate:
        mono = resample(mono, int(rate), sample_rate)
    return Audio(samples=np.ascontiguousarray(mono, dtype=np.float32), sample_rate=sample_rate,
                 source_rate=int(rate), source_frames=frames)


def resample(x: np.ndarray, rate_in: int, rate_out: int) -> np.ndarray:
    import soxr

    if rate_in == rate_out:
        return x.astype(np.float32, copy=False)
    return soxr.resample(x.astype(np.float32, copy=False), rate_in, rate_out, quality="HQ").astype(np.float32)


def frame_rms_db(x: np.ndarray, sample_rate: int, hop_s: float, win_s: float) -> np.ndarray:
    """RMS level in dBFS of windows of ``win_s`` centred on ``k * hop_s`` (k = 0, 1, ...).

    A full-scale sine reads about -3 dBFS.  Digital silence reads -120 dB.
    """
    hop = max(1, int(round(hop_s * sample_rate)))
    win = max(hop, int(round(win_s * sample_rate)))
    n = int(np.ceil(len(x) / hop)) if len(x) else 0
    if n == 0:
        return np.zeros(0)
    sq = np.square(x.astype(np.float64))
    csum = np.concatenate(([0.0], np.cumsum(sq)))
    centres = np.arange(n) * hop
    lo = np.clip(centres - win // 2, 0, len(x))
    hi = np.clip(centres + (win - win // 2), 0, len(x))
    count = np.maximum(hi - lo, 1)
    power = (csum[hi] - csum[lo]) / count
    return 10.0 * np.log10(np.maximum(power, 1e-12))
