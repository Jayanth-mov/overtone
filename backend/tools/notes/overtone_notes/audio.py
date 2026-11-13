"""Audio input: reading stems, resampling, and a simple level track for gating and velocity."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np


class AudioError(Exception):
    """The input audio is missing, unreadable or unusable."""


@dataclass
class Audio:
    samples: np.ndarray  # float32 [frames, channels], full scale = 1.0
    sample_rate: int

    @property
    def duration_s(self) -> float:
        return self.samples.shape[0] / float(self.sample_rate)

    @property
    def channels(self) -> int:
        return int(self.samples.shape[1])

    def mono(self) -> np.ndarray:
        return self.samples.mean(axis=1, dtype=np.float32) if self.channels > 1 else self.samples[:, 0].copy()


def load_audio(path: Path) -> Audio:
    """Read WAV / FLAC / AIFF / OGG / MP3 (anything libsndfile reads) as float32 [frames, channels]."""
    import soundfile as sf

    if not path.is_file():
        raise AudioError(f"input file not found: {path}")
    try:
        data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    except Exception as exc:  # soundfile raises LibsndfileError / RuntimeError / TypeError
        raise AudioError(f"cannot read {path.name}: {exc}") from exc
    if data.shape[0] == 0 or sr <= 0:
        raise AudioError(f"{path.name} contains no audio")
    if not np.isfinite(data).all():
        data = np.nan_to_num(data, nan=0.0, posinf=0.0, neginf=0.0)
    return Audio(samples=np.ascontiguousarray(data), sample_rate=int(sr))


def resample(x: np.ndarray, sr_in: int, sr_out: int) -> np.ndarray:
    """High-quality resampling (soxr) of a [frames] or [frames, channels] float32 array."""
    if sr_in == sr_out:
        return np.ascontiguousarray(x, dtype=np.float32)
    import soxr

    return np.ascontiguousarray(soxr.resample(x, sr_in, sr_out, quality="HQ"), dtype=np.float32)


@dataclass
class LevelTrack:
    """Short-time RMS level of a mono signal, in dBFS, on a regular grid."""

    hop_s: float
    db: np.ndarray  # one value per hop; frame k covers [k*hop - win/2, k*hop + win/2]

    def peak_db(self, start_s: float, end_s: float) -> float:
        """Loudest frame level between two times (clamped to the track)."""
        if self.db.size == 0:
            return -120.0
        a = int(np.floor(max(start_s, 0.0) / self.hop_s))
        b = int(np.ceil(max(end_s, 0.0) / self.hop_s)) + 1
        a = min(max(a, 0), self.db.size - 1)
        b = min(max(b, a + 1), self.db.size)
        return float(self.db[a:b].max())

    def percentile_db(self, q: float, floor_db: float = -100.0) -> float:
        """Percentile of the frame levels above ``floor_db`` (digital silence is ignored)."""
        active = self.db[self.db > floor_db]
        if active.size == 0:
            return -120.0
        return float(np.percentile(active, q))

    def loudest_db(self, seconds: float) -> float:
        """The level that the loudest ``seconds`` of the track reach (in total, not necessarily contiguous).

        Unlike a percentile this does not depend on how long the rest of the file is, so a part
        that plays for only a few seconds of a long stem still counts as present.
        """
        if self.db.size == 0:
            return -120.0
        k = min(self.db.size, max(1, int(np.ceil(seconds / self.hop_s))))
        return float(np.partition(self.db, self.db.size - k)[self.db.size - k])


def level_track(mono: np.ndarray, sr: int, *, win_s: float = 0.046, hop_s: float = 0.01) -> LevelTrack:
    """Sliding-window RMS (rectangular window, computed with a cumulative sum) in dBFS."""
    n = mono.shape[0]
    hop = max(1, int(round(hop_s * sr)))
    win = max(hop, int(round(win_s * sr)))
    if n == 0:
        return LevelTrack(hop_s=hop / sr, db=np.zeros(0, dtype=np.float32))
    sq = np.concatenate([[0.0], np.cumsum(mono.astype(np.float64) ** 2)])
    centres = np.arange(0, n, hop)
    lo = np.clip(centres - win // 2, 0, n)
    hi = np.clip(centres + win // 2, 0, n)
    count = np.maximum(hi - lo, 1)
    ms = (sq[hi] - sq[lo]) / count
    db = 10.0 * np.log10(np.maximum(ms, 1e-12))  # -120 dBFS floor
    return LevelTrack(hop_s=hop / sr, db=db.astype(np.float32))
