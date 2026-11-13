"""Audio input and stem output.

Input: anything libsndfile reads (the pipeline always passes ``audio.wav``: 44.1 kHz stereo
PCM16).  It is decoded block by block into one float32 (2, n) array; mono is copied to both
channels, more than two channels keep the first two, and other sample rates are resampled
to 44.1 kHz with soxr.

Output: one 44.1 kHz stereo PCM16 WAV per stem, written incrementally as the separator
finishes each stretch of audio, so memory does not grow with the song length.  Files are
written under a temporary name and renamed only when complete, and every stem ends up with
exactly as many frames as the (44.1 kHz) input.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import soundfile as sf

SAMPLE_RATE = 44100
CHANNELS = 2
_READ_BLOCK = 1 << 20  # frames per read


class AudioError(RuntimeError):
    """The input cannot be read or is unusable."""


@dataclass
class AudioInput:
    path: Path
    samples: np.ndarray  # float32, shape (2, num_samples), at SAMPLE_RATE
    source_rate: int
    source_channels: int
    source_frames: int
    source_format: str
    notes: list[str] = field(default_factory=list)

    @property
    def num_samples(self) -> int:
        return int(self.samples.shape[1])

    @property
    def duration_s(self) -> float:
        return self.num_samples / SAMPLE_RATE


def load_input(path: Path) -> AudioInput:
    """Decode ``path`` to float32 stereo at 44.1 kHz (see module docstring)."""
    if not path.is_file():
        raise AudioError(f"input file not found: {path}")
    try:
        info = sf.info(str(path))
    except (RuntimeError, sf.LibsndfileError) as exc:
        raise AudioError(f"cannot read {path.name}: {exc}") from exc
    if info.frames <= 0 or info.samplerate <= 0 or info.channels <= 0:
        raise AudioError(f"{path.name} contains no audio")

    notes: list[str] = []
    frames, channels, rate = int(info.frames), int(info.channels), int(info.samplerate)
    out = np.empty((CHANNELS, frames), dtype=np.float32)
    pos = 0
    try:
        with sf.SoundFile(str(path)) as f:
            while pos < frames:
                block = f.read(min(_READ_BLOCK, frames - pos), dtype="float32", always_2d=True)
                n = block.shape[0]
                if n == 0:
                    break
                if channels == 1:
                    out[0, pos:pos + n] = block[:, 0]
                    out[1, pos:pos + n] = block[:, 0]
                else:
                    out[0, pos:pos + n] = block[:, 0]
                    out[1, pos:pos + n] = block[:, 1]
                pos += n
    except (RuntimeError, sf.LibsndfileError) as exc:
        raise AudioError(f"cannot decode {path.name}: {exc}") from exc
    if pos < frames:
        # Some compressed formats report an estimated length; keep what was decoded.
        notes.append(f"decoded {pos} of {frames} reported frames")
        out = np.ascontiguousarray(out[:, :pos])
    if pos == 0:
        raise AudioError(f"{path.name} contains no audio")
    if channels == 1:
        notes.append("mono input: copied to both channels")
    elif channels > 2:
        notes.append(f"{channels}-channel input: separated the first two channels")
    if not np.isfinite(out).all():
        np.nan_to_num(out, copy=False, nan=0.0, posinf=1.0, neginf=-1.0)
        notes.append("replaced non-finite samples with 0")

    if rate != SAMPLE_RATE:
        import soxr  # local import: only needed for unusual inputs

        out = np.ascontiguousarray(soxr.resample(out.T, rate, SAMPLE_RATE, quality="VHQ").T, dtype=np.float32)
        notes.append(f"resampled {rate} Hz to {SAMPLE_RATE} Hz ({pos} -> {out.shape[1]} samples)")

    return AudioInput(path=path, samples=out, source_rate=rate, source_channels=channels, source_frames=pos,
                      source_format=f"{info.format}/{info.subtype}", notes=notes)


def float_to_pcm16(x: np.ndarray) -> tuple[np.ndarray, int]:
    """Round to int16 (x * 32768, the inverse of libsndfile's int16 -> float read) and clip.

    Returns the samples and how many had to be clipped.
    """
    scaled = np.rint(x * 32768.0)
    clipped = int(np.count_nonzero((scaled > 32767.0) | (scaled < -32768.0)))
    np.clip(scaled, -32768.0, 32767.0, out=scaled)
    return scaled.astype(np.int16), clipped


class StemWriter:
    """Streams (stems, 2, n) float blocks into one PCM16 WAV per stem.

    Files are written as ``.<name>.wav.partial`` and renamed to ``<name>.wav`` by
    :meth:`finish`, which also checks that exactly ``num_samples`` frames were written.
    :meth:`abort` removes everything written so far.
    """

    def __init__(self, out_dir: Path, names: list[str], num_samples: int) -> None:
        self.out_dir = out_dir
        self.names = list(names)
        self.num_samples = num_samples
        self.written = 0
        self.clipped = {n: 0 for n in names}
        self.peak = {n: 0.0 for n in names}
        self.final = {n: out_dir / f"{n}.wav" for n in names}
        self.partial = {n: out_dir / f".{n}.wav.partial" for n in names}
        self._files: dict[str, sf.SoundFile] = {}
        out_dir.mkdir(parents=True, exist_ok=True)
        try:
            for n in names:
                self._files[n] = sf.SoundFile(str(self.partial[n]), "w", samplerate=SAMPLE_RATE, channels=CHANNELS,
                                              subtype="PCM_16", format="WAV")
        except Exception:
            self.abort()
            raise

    def write(self, block: np.ndarray) -> None:
        """Append ``block`` shaped (len(names), 2, n)."""
        if block.ndim != 3 or block.shape[0] != len(self.names) or block.shape[1] != CHANNELS:
            raise ValueError(f"expected a ({len(self.names)}, {CHANNELS}, n) block, got {block.shape}")
        n = block.shape[2]
        if self.written + n > self.num_samples:
            raise ValueError(f"writing {n} samples would exceed {self.num_samples} (at {self.written})")
        for i, name in enumerate(self.names):
            pcm, clipped = float_to_pcm16(block[i].T)
            self.clipped[name] += clipped
            if n:
                self.peak[name] = max(self.peak[name], float(np.abs(block[i]).max()))
            self._files[name].write(pcm)
        self.written += n

    def finish(self) -> dict[str, Path]:
        if self.written != self.num_samples:
            self.abort()
            raise RuntimeError(f"wrote {self.written} samples per stem, expected {self.num_samples}")
        for f in self._files.values():
            f.close()
        self._files.clear()
        for n in self.names:
            os.replace(self.partial[n], self.final[n])
        return dict(self.final)

    def abort(self) -> None:
        for f in self._files.values():
            try:
                f.close()
            except Exception:  # noqa: BLE001 - best effort cleanup
                pass
        self._files.clear()
        for p in self.partial.values():
            try:
                p.unlink()
            except FileNotFoundError:
                pass
            # exFAT: macOS may have created an AppleDouble sidecar next to the file.
            try:
                (p.parent / f"._{p.name}").unlink()
            except (FileNotFoundError, OSError):
                pass
