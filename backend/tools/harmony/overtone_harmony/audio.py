"""Audio loading: the mix or a combination of separated stems, as mono float32 at a target rate."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np
import soundfile as sf
import soxr

CANONICAL_STEMS: tuple[str, ...] = ("vocals", "drums", "bass", "guitar", "piano", "other")
# "Mix minus vocals and drums": every pitched accompaniment stem a separation model can produce.
HARMONIC_STEMS: tuple[str, ...] = ("bass", "guitar", "piano", "other")

SOURCES: tuple[str, ...] = ("auto", "mix", "stems", "both")


class AudioError(RuntimeError):
    pass


def read_audio(path: Path) -> tuple[np.ndarray, int]:
    """Read any audio file as float32 ``(channels, samples)`` plus its sample rate.

    libsndfile handles WAV/FLAC/OGG/AIFF/MP3; anything else falls back to librosa's
    loader (audioread/ffmpeg).
    """
    try:
        data, sr = sf.read(str(path), dtype="float32", always_2d=True)
        return np.ascontiguousarray(data.T), int(sr)
    except (sf.LibsndfileError, RuntimeError, TypeError) as exc:
        sf_error = exc
    try:
        import librosa

        y, sr = librosa.load(str(path), sr=None, mono=False)
    except Exception as exc:  # noqa: BLE001 - report both failures
        raise AudioError(f"cannot read audio {path}: {sf_error}; {exc}") from exc
    y = np.atleast_2d(np.asarray(y, dtype=np.float32))
    return y, int(sr)


def audio_duration(path: Path) -> float:
    """Exact duration in seconds (sample count / rate) without decoding when possible."""
    try:
        info = sf.info(str(path))
        if info.frames > 0 and info.samplerate > 0:
            return info.frames / info.samplerate
    except (sf.LibsndfileError, RuntimeError, TypeError):
        pass
    y, sr = read_audio(path)
    return y.shape[1] / sr


def to_mono(y: np.ndarray) -> np.ndarray:
    return y.mean(axis=0) if y.ndim == 2 else y


def resample(y: np.ndarray, sr_in: int, sr_out: int) -> np.ndarray:
    if sr_in == sr_out:
        return np.ascontiguousarray(y, dtype=np.float32)
    # soxr "HQ" is librosa's default resampler (res_type="soxr_hq"), as used for training features.
    return soxr.resample(np.ascontiguousarray(y, dtype=np.float32), sr_in, sr_out, quality="HQ").astype(np.float32)


def load_mono(path: Path, sr: int) -> np.ndarray:
    y, file_sr = read_audio(path)
    mono = to_mono(y)
    if not np.all(np.isfinite(mono)):  # float files can carry NaN/Inf, which would poison the CQT
        mono = np.nan_to_num(mono, nan=0.0, posinf=0.0, neginf=0.0)
    return resample(mono, file_sr, sr)


def stem_paths(stems_dir: Path | None) -> dict[str, Path]:
    """Canonical stems present in ``stems_dir`` (never globbed: exFAT leaves "._*" files around)."""
    if stems_dir is None:
        return {}
    return {name: stems_dir / f"{name}.wav" for name in CANONICAL_STEMS if (stems_dir / f"{name}.wav").is_file()}


@dataclass
class Source:
    y: np.ndarray  # mono float32 at ``sr``
    sr: int
    name: str  # "mix" or "stems"
    description: str  # human readable, e.g. "bass+guitar+piano+other stems"


def load_harmonic_stems(stems_dir: Path, sr: int, mix_info: tuple[int, int] | None, warn) -> Source | None:
    """Sum of the pitched accompaniment stems (mix minus vocals and drums), or None if there are none.

    ``mix_info`` is the mix's ``(num_samples, sample_rate)`` (see :func:`audio_info`): every stem
    is padded or trimmed to the mix's length, measured at the stem's own sample rate.
    """
    present = stem_paths(stems_dir)
    names = [n for n in HARMONIC_STEMS if n in present]
    if not names:
        return None
    total: np.ndarray | None = None
    file_sr = None
    for name in names:
        y, s = read_audio(present[name])
        if file_sr is None:
            file_sr = s
        elif s != file_sr:
            raise AudioError(f"stem {name} has sample rate {s}, expected {file_sr}")
        mono = to_mono(y)
        if not np.all(np.isfinite(mono)):
            mono = np.nan_to_num(mono, nan=0.0, posinf=0.0, neginf=0.0)
        if mix_info is not None and mix_info[1] > 0:
            expected = int(round(mix_info[0] * s / mix_info[1]))  # the mix's length at this stem's rate
            if len(mono) != expected:
                warn(f"stem {name} has {len(mono)} samples at {s} Hz but the mix is {expected} long; "
                     "padding/trimming it")
                mono = np.pad(mono, (0, max(0, expected - len(mono))))[:expected]
        if total is None:
            total = mono.astype(np.float32, copy=True)
        else:
            if len(mono) != len(total):
                n = max(len(mono), len(total))
                total = np.pad(total, (0, n - len(total)))
                mono = np.pad(mono, (0, n - len(mono)))
            total += mono
    assert total is not None and file_sr is not None
    return Source(resample(total, file_sr, sr), sr, "stems", "+".join(names) + " stems")


def audio_info(path: Path) -> tuple[int, int] | None:
    """``(num_samples, sample_rate)`` of an audio file without decoding it, or None if unknown."""
    try:
        info = sf.info(str(path))
    except (sf.LibsndfileError, RuntimeError, TypeError):
        return None
    return (int(info.frames), int(info.samplerate)) if info.samplerate > 0 else None
