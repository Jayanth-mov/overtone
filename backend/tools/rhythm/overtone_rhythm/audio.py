"""Audio input: read a file as mono float32 at the analysis rate (22.05 kHz).

The pipeline always passes ``audio.wav`` (44.1 kHz stereo PCM16), which libsndfile reads
directly; FLAC, OGG and MP3 also work through libsndfile. Anything else (m4a, aiff variants
libsndfile rejects) is decoded with ffmpeg when it is installed, streamed through a pipe so no
temporary file is written.

The file is read in blocks, mixed to mono and resampled as a stream (soxr's streaming
resampler gives bit-identical output to a one-shot resample), so peak memory is the mono
22.05 kHz result, not the whole 44.1 kHz stereo file: about 0.3 GB per hour of audio instead
of 2 GB.
"""

from __future__ import annotations

import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import soundfile as sf
import soxr

ANALYSIS_SR = 22050  # Beat This! and the section features both work at 22.05 kHz
BLOCK_FRAMES = 1 << 18  # ~6 s at 44.1 kHz per read
_FFMPEG_DIRS = ("/opt/homebrew/bin", "/usr/local/bin")


class AudioError(Exception):
    """The input could not be read as audio."""


@dataclass
class Audio:
    samples: np.ndarray  # mono float32 at ``sr``
    sr: int
    duration_s: float  # duration of the *source* file (frames / source rate)
    source_sr: int
    channels: int


def _find_ffmpeg() -> str | None:
    found = shutil.which("ffmpeg")
    if found:
        return found
    for d in _FFMPEG_DIRS:
        candidate = Path(d) / "ffmpeg"
        if candidate.is_file():
            return str(candidate)
    return None


def _decode_with_ffmpeg(path: Path, sr: int) -> tuple[np.ndarray, float, int, int]:
    ffmpeg = _find_ffmpeg()
    if ffmpeg is None:
        raise AudioError(f"{path.name}: unsupported audio format (and ffmpeg is not installed)")
    cmd = [ffmpeg, "-nostdin", "-v", "error", "-i", str(path), "-map", "0:a:0",
           "-f", "f32le", "-acodec", "pcm_f32le", "-ac", "1", "-ar", str(sr), "pipe:1"]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if proc.returncode != 0 or not proc.stdout:
        detail = proc.stderr.decode("utf-8", "replace").strip().splitlines()
        raise AudioError(f"{path.name}: could not decode audio ({detail[-1] if detail else 'ffmpeg failed'})")
    y = np.frombuffer(proc.stdout, dtype="<f4").astype(np.float32)
    return y, len(y) / sr, sr, 1


def _read_with_soundfile(path: Path, sr: int) -> tuple[np.ndarray, float, int, int]:
    """Mono ``sr`` samples, source duration, source rate and channel count, read block-wise."""
    with sf.SoundFile(str(path)) as fh:
        source_sr, channels = int(fh.samplerate), int(fh.channels)
        stream = soxr.ResampleStream(source_sr, sr, 1, dtype="float32", quality="HQ") if source_sr != sr else None
        pieces: list[np.ndarray] = []
        frames = 0
        while True:
            block = fh.read(BLOCK_FRAMES, dtype="float32", always_2d=True)
            if len(block) == 0:
                break
            frames += len(block)
            mono = block.mean(axis=1, dtype=np.float32) if channels > 1 else block[:, 0].copy()
            pieces.append(stream.resample_chunk(mono) if stream is not None else mono)
        if stream is not None:
            pieces.append(stream.resample_chunk(np.zeros(0, dtype=np.float32), last=True))
    y = np.concatenate(pieces) if pieces else np.zeros(0, dtype=np.float32)
    return y, (frames / source_sr if source_sr else 0.0), source_sr, channels


def load(path: str | Path, sr: int = ANALYSIS_SR) -> Audio:
    """Read ``path``, mix to mono and resample to ``sr`` (soxr, high quality)."""
    path = Path(path)
    if not path.is_file():
        raise AudioError(f"input file not found: {path}")
    try:
        y, duration, source_sr, channels = _read_with_soundfile(path, sr)
    except (sf.LibsndfileError, RuntimeError, ValueError):
        y, duration, source_sr, channels = _decode_with_ffmpeg(path, sr)
    if len(y) == 0 or duration <= 0:
        raise AudioError(f"{path.name} contains no audio")
    if round(duration, 4) <= 0:  # below the tools' 0.1 ms time resolution: [0, duration] would be empty
        raise AudioError(f"{path.name} is too short to analyse ({duration * 1000:.3f} ms)")
    y = np.ascontiguousarray(y, dtype=np.float32)
    if not np.isfinite(y).all():
        y = np.nan_to_num(y, nan=0.0, posinf=0.0, neginf=0.0)
    return Audio(samples=y, sr=sr, duration_s=float(duration), source_sr=int(source_sr), channels=int(channels))
