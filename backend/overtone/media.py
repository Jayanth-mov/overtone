"""Audio ingest and derived media: ffprobe/ffmpeg conversion, waveform peaks, spectrogram tiles.

* :func:`probe` reads an upload's duration, channels and title/artist tags with ffprobe.
* :func:`convert_to_wav` turns any common format into the canonical ``audio.wav``:
  44.1 kHz, stereo, PCM16, canonical 44-byte header (no metadata chunks).
* :func:`compute_peaks` builds the waveform overview the editor draws (spec §5 ``/peaks``).
* :func:`render_spectrogram` writes magma-coloured, log-frequency PNG tiles (spec §5 ``/spectrogram``).
* :class:`DerivedMedia` makes peaks/spectrograms on demand (stems) and serialises concurrent requests.
"""

from __future__ import annotations

import base64
import io
import json
import logging
import math
import os
import subprocess
import threading
from collections.abc import Callable
from dataclasses import asdict, dataclass
from functools import lru_cache
from pathlib import Path

import numpy as np
import scipy.fft
import scipy.sparse
import soundfile as sf
from numpy.lib.stride_tricks import sliding_window_view
from PIL import Image

from .library import SongPaths
from .procs import CancelToken, kill_process_group
from .schema import PeaksResponse, SpectrogramMeta
from .util import atomic_write_text, rmtree, temp_sibling, unlink_quiet

log = logging.getLogger("overtone.media")

SAMPLE_RATE = 44100
PEAK_SAMPLES_PER_BIN = 256

ProgressFn = Callable[[float, str | None], None]


class MediaError(Exception):
    """A user-facing media problem: unreadable file, no audio stream, conversion failure."""


# --------------------------------------------------------------------------- #
# Probe
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class ProbeResult:
    duration_s: float
    channels: int
    sample_rate: int
    codec: str
    format_name: str
    title: str | None
    artist: str | None


_TITLE_KEYS = ("title",)
_ARTIST_KEYS = ("artist", "album_artist", "albumartist", "performer", "artists", "composer")


def _tag(tags: dict[str, str], keys: tuple[str, ...]) -> str | None:
    lowered = {k.lower(): v for k, v in tags.items()}
    for key in keys:
        value = lowered.get(key)
        if isinstance(value, str):
            value = value.replace("\x00", " ").strip()
            if value:
                return value[:300]
    return None


def probe(path: Path, ffprobe: str, timeout_s: float = 60.0) -> ProbeResult:
    """Inspect a media file.  Raises :class:`MediaError` when it holds no decodable audio stream."""
    cmd = [ffprobe, "-hide_banner", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)]
    try:
        out = subprocess.run(cmd, capture_output=True, timeout=timeout_s, check=False)
    except FileNotFoundError as exc:
        raise MediaError(f"ffprobe not found ({ffprobe}); install ffmpeg") from exc
    except subprocess.TimeoutExpired as exc:
        raise MediaError("ffprobe timed out reading the file") from exc
    if out.returncode != 0:
        detail = out.stderr.decode("utf-8", "replace").strip().splitlines()
        raise MediaError(f"Not a readable media file ({detail[-1] if detail else 'ffprobe failed'})")
    try:
        info = json.loads(out.stdout or b"{}")
    except json.JSONDecodeError as exc:
        raise MediaError("ffprobe returned unreadable output") from exc
    streams = info.get("streams") or []
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if audio is None:
        raise MediaError("The file has no audio stream")
    fmt = info.get("format") or {}
    duration = _float(audio.get("duration")) or _float(fmt.get("duration")) or 0.0
    tags: dict[str, str] = {}
    tags.update(fmt.get("tags") or {})
    tags.update(audio.get("tags") or {})  # Ogg/Opus keep Vorbis comments on the stream
    return ProbeResult(
        duration_s=duration,
        channels=int(audio.get("channels") or 2),
        sample_rate=int(_float(audio.get("sample_rate")) or 0),
        codec=str(audio.get("codec_name") or "unknown"),
        format_name=str(fmt.get("format_name") or "unknown"),
        title=_tag(tags, _TITLE_KEYS),
        artist=_tag(tags, _ARTIST_KEYS),
    )


def _float(value: object) -> float | None:
    try:
        f = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) and f > 0 else None


def ffmpeg_version(ffmpeg: str) -> str | None:
    try:
        out = subprocess.run([ffmpeg, "-hide_banner", "-version"], capture_output=True, timeout=10, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    first = out.stdout.decode("utf-8", "replace").splitlines()[:1]
    return first[0].split(" Copyright")[0].strip() if out.returncode == 0 and first else None


# --------------------------------------------------------------------------- #
# Conversion
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class WavInfo:
    sample_rate: int
    channels: int
    frames: int
    subtype: str

    @property
    def duration_s(self) -> float:
        return self.frames / self.sample_rate if self.sample_rate else 0.0

    @property
    def canonical(self) -> bool:
        return self.sample_rate == SAMPLE_RATE and self.channels == 2 and self.subtype == "PCM_16"


def wav_info(path: Path) -> WavInfo:
    info = sf.info(str(path))
    return WavInfo(sample_rate=int(info.samplerate), channels=int(info.channels), frames=int(info.frames),
                   subtype=str(info.subtype))


def run_ffmpeg(
    args: list[str],
    *,
    ffmpeg: str,
    duration_s: float | None = None,
    token: CancelToken | None = None,
    progress: ProgressFn | None = None,
    timeout_s: float = 1800.0,
) -> None:
    """Run ffmpeg (own process group, killable through ``token``) and report progress 0..1."""
    cmd = [ffmpeg, "-hide_banner", "-nostdin", "-y", "-v", "error", "-progress", "pipe:1", "-nostats", *args]
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    except FileNotFoundError as exc:
        raise MediaError(f"ffmpeg not found ({ffmpeg}); install ffmpeg") from exc
    if token is not None:
        token.register(proc)
    stderr_chunks: list[bytes] = []
    timed_out = threading.Event()

    def drain_stderr() -> None:
        assert proc.stderr is not None
        for chunk in iter(lambda: proc.stderr.read(4096), b""):  # type: ignore[union-attr]
            stderr_chunks.append(chunk)
            if len(stderr_chunks) > 64:
                del stderr_chunks[:32]

    def on_timeout() -> None:
        timed_out.set()
        kill_process_group(proc, 2.0)

    reader = threading.Thread(target=drain_stderr, daemon=True)
    reader.start()
    timer = threading.Timer(timeout_s, on_timeout)
    timer.daemon = True
    timer.start()
    try:
        assert proc.stdout is not None
        for raw in proc.stdout:
            key, _, value = raw.decode("utf-8", "replace").strip().partition("=")
            if key == "out_time_us" and progress and duration_s:
                try:
                    progress(min(1.0, max(0.0, int(value) / 1e6 / duration_s)), None)
                except ValueError:
                    pass
        rc = proc.wait()
    finally:
        timer.cancel()
        if token is not None:
            token.unregister(proc)
        reader.join(timeout=5)
    if token is not None:
        token.check()
    if timed_out.is_set():
        raise MediaError(f"ffmpeg timed out after {timeout_s:.0f} s")
    if rc != 0:
        lines = b"".join(stderr_chunks).decode("utf-8", "replace").strip().splitlines()
        raise MediaError(f"ffmpeg failed: {lines[-1] if lines else f'exit code {rc}'}")


# ffmpeg's default mono -> stereo upmix treats mono as a centre channel and lowers it by 3 dB;
# a mono recording should instead play at the same level on both sides.
MONO_TO_STEREO = ["-af", "pan=stereo|c0=c0|c1=c0"]


def convert_to_wav(
    src: Path,
    dst: Path,
    *,
    ffmpeg: str,
    duration_hint: float | None = None,
    channels: int | None = None,
    token: CancelToken | None = None,
    progress: ProgressFn | None = None,
) -> WavInfo:
    """Decode ``src`` to 44.1 kHz stereo PCM16 WAV at ``dst`` (atomically).  Returns the WAV's info.

    Mono (``channels == 1``) is copied to both channels at full level; multichannel is downmixed
    by ffmpeg's standard matrix.  Metadata and chapters are dropped and bit-exact flags keep the
    header canonical (44 bytes), which makes the file trivial to parse and to serve with ranges.
    """
    tmp = temp_sibling(dst)
    args = [
        "-i", str(src),
        "-map", "0:a:0", "-vn", "-sn", "-dn",
        "-map_metadata", "-1", "-map_chapters", "-1",
        "-fflags", "+bitexact", "-flags:a", "+bitexact",
        *(MONO_TO_STEREO if channels == 1 else []),
        "-ac", "2", "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le",
        "-f", "wav", str(tmp),
    ]  # fmt: skip
    timeout = 600.0 + 2.0 * (duration_hint or 0.0)
    try:
        run_ffmpeg(args, ffmpeg=ffmpeg, duration_s=duration_hint, token=token, progress=progress, timeout_s=timeout)
        info = wav_info(tmp)
        if info.frames <= 0:
            raise MediaError("No audio could be decoded from the file")
        if not info.canonical:  # pragma: no cover - ffmpeg honours the flags above
            raise MediaError(f"Unexpected conversion result: {info}")
        os.replace(tmp, dst)
        return info
    except BaseException:
        unlink_quiet(tmp)
        raise


def conform_wav(src: Path, dst: Path, *, frames: int, ffmpeg: str, token: CancelToken | None = None) -> list[str]:
    """Write ``src`` to ``dst`` as canonical 44.1 kHz stereo PCM16 with exactly ``frames`` frames.

    Used for tool outputs (stems) that should already match the mix.  Returns the fixes applied
    (empty when the file was already right and was simply moved).
    """
    fixes: list[str] = []
    info = wav_info(src)
    work = src
    if info.sample_rate != SAMPLE_RATE or info.channels != 2:
        fixes.append(f"converted {info.sample_rate} Hz/{info.channels} ch to 44100 Hz/2 ch")
        converted = temp_sibling(dst, "conv")
        upmix = MONO_TO_STEREO if info.channels == 1 else []
        args = ["-i", str(src), *upmix, "-ac", "2", "-ar", str(SAMPLE_RATE), "-c:a", "pcm_s16le", "-f", "wav",
                str(converted)]
        run_ffmpeg(args, ffmpeg=ffmpeg, token=token)
        work = converted
        info = wav_info(work)
    try:
        if info.frames == frames and info.subtype == "PCM_16":
            os.replace(work, dst)
            return fixes
        if info.subtype != "PCM_16":
            fixes.append(f"converted {info.subtype} to PCM_16")
        if info.frames != frames:
            fixes.append(f"{'padded' if info.frames < frames else 'trimmed'} {info.frames} to {frames} samples")
        data, _ = sf.read(str(work), dtype="float32", always_2d=True, frames=min(info.frames, frames))
        out = np.zeros((frames, 2), dtype=np.int16)
        out[: data.shape[0]] = _float_to_pcm16(data)
        tmp = temp_sibling(dst)
        try:
            sf.write(str(tmp), out, SAMPLE_RATE, subtype="PCM_16", format="WAV")
            os.replace(tmp, dst)
        finally:
            unlink_quiet(tmp)
        return fixes
    finally:
        if work != src:
            unlink_quiet(work)


def _float_to_pcm16(x: np.ndarray) -> np.ndarray:
    return np.clip(np.rint(x * 32768.0), -32768, 32767).astype(np.int16)


# --------------------------------------------------------------------------- #
# Peaks
# --------------------------------------------------------------------------- #


def compute_peaks(wav_path: Path, samples_per_bin: int = PEAK_SAMPLES_PER_BIN) -> PeaksResponse:
    """Min/max per ``samples_per_bin`` samples per channel, as int8 (sample × 128, floor/ceil).

    Layout of ``data`` (base64): bin-major, channel-minor, ``[min, max]`` pairs, i.e.
    ``bin0.ch0.min, bin0.ch0.max, bin0.ch1.min, bin0.ch1.max, bin1.ch0.min, ...``.
    Rounding is outward (min floors, max ceils), so any non-silent bin is visible and
    digital silence is exactly 0.
    """
    with sf.SoundFile(str(wav_path)) as f:
        sr, channels, frames = int(f.samplerate), int(f.channels), int(f.frames)
        n_bins = (frames + samples_per_bin - 1) // samples_per_bin
        out = np.zeros((n_bins, channels, 2), dtype=np.int8)
        block_bins = 4096
        b = 0
        while b < n_bins:
            want = min(block_bins, n_bins - b)
            data = f.read(want * samples_per_bin, dtype="float32", always_2d=True)
            if data.shape[0] == 0:
                break
            got_bins = (data.shape[0] + samples_per_bin - 1) // samples_per_bin
            pad = got_bins * samples_per_bin - data.shape[0]
            if pad:
                # pad the partial last bin with its own edge value so it does not invent a zero crossing
                data = np.concatenate([data, np.repeat(data[-1:], pad, axis=0)])
            blocks = data.reshape(got_bins, samples_per_bin, channels)
            mins = np.floor(blocks.min(axis=1) * 128.0)
            maxs = np.ceil(blocks.max(axis=1) * 128.0)
            out[b : b + got_bins, :, 0] = np.clip(mins, -128, 127).astype(np.int8)
            out[b : b + got_bins, :, 1] = np.clip(maxs, -128, 127).astype(np.int8)
            b += got_bins
    return PeaksResponse(
        sample_rate=sr,
        samples_per_bin=samples_per_bin,
        channels=channels,
        length=n_bins,
        data=base64.b64encode(out.tobytes()).decode("ascii"),
    )


def write_peaks(wav_path: Path, out_path: Path) -> PeaksResponse:
    peaks = compute_peaks(wav_path)
    atomic_write_text(out_path, peaks.model_dump_json(), fsync=False)
    return peaks


# --------------------------------------------------------------------------- #
# Spectrogram
# --------------------------------------------------------------------------- #

# Polynomial fit (Matt Zucker, 2019) of matplotlib's "magma" colormap (CC0, by Nathaniel
# Smith and Stéfan van der Walt): rgb(t) = sum(c_k * t^k).  Within ~1 % of the original table.
_MAGMA_COEFFS = np.array(
    [
        [-0.002136485053939582, -0.000749655052795221, -0.005386127855323933],
        [0.2516605407371642, 0.6775232436837668, 2.494026599312351],
        [8.353717279216625, -3.577719514958484, 0.3144679030132573],
        [-27.66873308576866, 14.26473078096533, -13.64921318813922],
        [52.17613981234068, -27.94360607168351, 12.94416944238394],
        [-50.76852536473588, 29.04658282127291, 4.23415299384598],
        [18.65570506591883, -11.48977351997711, -5.601961508734096],
    ]
)


@lru_cache(maxsize=4)
def magma_lut(n: int = 256) -> np.ndarray:
    """``(n, 3)`` uint8 magma palette, dark (index 0) to bright (index n-1)."""
    t = np.linspace(0.0, 1.0, n)[:, None]
    rgb = sum(c[None, :] * t**k for k, c in enumerate(_MAGMA_COEFFS))
    return np.clip(np.rint(np.asarray(rgb) * 255.0), 0, 255).astype(np.uint8)


@dataclass(frozen=True)
class SpectrogramParams:
    """Rendering parameters.  Changing any of them invalidates cached tiles automatically.

    Detail comes from three STFT resolutions blended across the log-frequency axis: long
    windows where the musical notes are close together (bass), short ones where timing matters
    more than pitch (cymbals, consonants).  Each column is centred on its 10 ms slot.
    """

    sample_rate: int = SAMPLE_RATE
    hop: int = 441  # 100 columns per second at 44.1 kHz
    tile_width: int = 2048  # wide tiles: every file costs >= 1 MB (+ its AppleDouble twin) on exFAT
    height: int = 512
    f_min: float = 30.0
    f_max: float = 16000.0
    db_floor: float = -100.0  # dBFS (a full-scale sine peaks at 0 dB) mapped to the darkest colour
    db_ceil: float = -10.0  # mapped to the brightest colour
    # > 1 darkens the lower part of the range: quiet detail stays visible, typical mix levels sit
    # in the purple-red middle of magma and only loud partials reach yellow/white.
    gamma: float = 1.6
    bands: tuple[tuple[int, float], ...] = ((8192, 250.0), (4096, 1200.0), (2048, math.inf))
    crossfade_octaves: float = 0.6
    version: int = 2

    @property
    def px_per_second(self) -> float:
        return self.sample_rate / self.hop

    def render_info(self) -> dict[str, object]:
        info = asdict(self)
        info["bands"] = [[n, None if math.isinf(f) else f] for n, f in self.bands]
        return info


DEFAULT_SPECTROGRAM = SpectrogramParams()


def row_frequencies(p: SpectrogramParams) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """``(lo, hi, centre)`` in Hz for each image row; row 0 is the top (``f_max``).

    The vertical axis is logarithmic: the frequency at fractional height ``y`` (0 = top edge,
    1 = bottom edge) is ``f_max * (f_min / f_max) ** y``.
    """
    r = np.arange(p.height, dtype=np.float64)
    ratio = p.f_min / p.f_max
    hi = p.f_max * ratio ** (r / p.height)
    lo = p.f_max * ratio ** ((r + 1) / p.height)
    centre = p.f_max * ratio ** ((r + 0.5) / p.height)
    return lo, hi, centre


def _band_weights(p: SpectrogramParams, centre: np.ndarray) -> np.ndarray:
    """``(len(bands), height)`` blend weights; each row's weights sum to 1."""
    k = len(p.bands)
    crossovers = [f for _, f in p.bands[:-1]]
    # s[j]: how far each row is above crossover j (smoothstep over `crossfade_octaves`)
    s = np.ones((k + 1, centre.size))
    s[k] = 0.0
    for j, fc in enumerate(crossovers, start=1):
        x = np.clip((np.log2(centre / fc) / p.crossfade_octaves) + 0.5, 0.0, 1.0)
        s[j] = x * x * (3.0 - 2.0 * x)
    return s[:-1] - s[1:]


@lru_cache(maxsize=8)
def _band_matrices(p: SpectrogramParams) -> list[tuple[int, scipy.sparse.csr_matrix, np.ndarray]]:
    """Per band: ``(n_fft, W, window)`` with ``W`` mapping power bins to (blended) image rows.

    Rows narrower than one FFT bin interpolate between the two nearest bins; wider rows
    average the bins they cover, weighted by overlap.
    """
    lo, hi, centre = row_frequencies(p)
    alpha = _band_weights(p, centre)
    out = []
    for k, (n_fft, _) in enumerate(p.bands):
        df = p.sample_rate / n_fft
        n_bins = n_fft // 2 + 1
        rows: list[int] = []
        cols: list[int] = []
        vals: list[float] = []
        for r in range(p.height):
            a = alpha[k, r]
            if a <= 1e-6:
                continue
            width = hi[r] - lo[r]
            if width <= df:
                pos = centre[r] / df
                i0 = int(math.floor(pos))
                t = pos - i0
                for i, w in ((i0, 1.0 - t), (i0 + 1, t)):
                    if 0 <= i < n_bins and w > 0:
                        rows.append(r)
                        cols.append(i)
                        vals.append(a * w)
            else:
                first = int(math.floor(lo[r] / df + 0.5))
                last = int(math.floor(hi[r] / df + 0.5))
                for i in range(max(first, 0), min(last, n_bins - 1) + 1):
                    overlap = min(hi[r], (i + 0.5) * df) - max(lo[r], (i - 0.5) * df)
                    if overlap > 0:
                        rows.append(r)
                        cols.append(i)
                        vals.append(a * overlap / width)
        w = scipy.sparse.csr_matrix(
            (np.asarray(vals, dtype=np.float32), (rows, cols)), shape=(p.height, n_bins), dtype=np.float32
        )
        window = np.hanning(n_fft + 1)[:-1].astype(np.float32)  # periodic Hann
        out.append((n_fft, w, window))
    return out


def _read_mono(f: sf.SoundFile, start: int, length: int) -> np.ndarray:
    """Mono float32 samples ``[start, start + length)``, zero-filled outside the file."""
    out = np.zeros(length, dtype=np.float32)
    a, b = max(start, 0), min(start + length, f.frames)
    if b > a:
        f.seek(a)
        data = f.read(b - a, dtype="float32", always_2d=True)
        out[a - start : a - start + data.shape[0]] = data.mean(axis=1)
    return out


def spectrogram_columns(f: sf.SoundFile, c0: int, n_cols: int, p: SpectrogramParams) -> np.ndarray:
    """Power (linear, sine-normalised) for columns ``[c0, c0 + n_cols)``: shape ``(height, n_cols)``."""
    bands = _band_matrices(p)
    max_n = max(n for n, _, _ in bands)
    seg_start = c0 * p.hop + p.hop // 2 - max_n // 2
    seg = _read_mono(f, seg_start, (n_cols - 1) * p.hop + max_n)
    acc = np.zeros((p.height, n_cols), dtype=np.float32)
    for n_fft, w, window in bands:
        off = max_n // 2 - n_fft // 2
        frames = sliding_window_view(seg[off : off + (n_cols - 1) * p.hop + n_fft], n_fft)[:: p.hop]
        spec = scipy.fft.rfft(frames * window, axis=1, workers=-1)
        norm = (2.0 / float(window.sum())) ** 2
        power = (spec.real**2 + spec.imag**2).astype(np.float32) * np.float32(norm)
        acc += np.asarray(w @ power.T, dtype=np.float32)
    return acc


def power_to_index(power: np.ndarray, p: SpectrogramParams) -> np.ndarray:
    """Palette index 0..255 for linear power: fixed dB window, then a perceptual gamma."""
    db = 10.0 * np.log10(np.maximum(power, 1e-14))
    v = np.clip((db - p.db_floor) / (p.db_ceil - p.db_floor), 0.0, 1.0)
    return np.rint(255.0 * v**p.gamma).astype(np.uint8)


def expected_meta(frames: int, p: SpectrogramParams) -> SpectrogramMeta:
    total_cols = max(1, math.ceil(frames / p.hop))
    return SpectrogramMeta(
        px_per_second=p.px_per_second,
        tile_width=p.tile_width,
        height=p.height,
        f_min=p.f_min,
        f_max=p.f_max,
        scale="log",
        tiles=math.ceil(total_cols / p.tile_width),
    )


def render_spectrogram(
    wav_path: Path,
    out_dir: Path,
    *,
    params: SpectrogramParams = DEFAULT_SPECTROGRAM,
    token: CancelToken | None = None,
    progress: ProgressFn | None = None,
) -> SpectrogramMeta:
    """Render ``out_dir/<i>.png`` tiles plus ``meta.json`` for one WAV (mono mix of its channels).

    Every tile is exactly ``tile_width`` x ``height`` px (8-bit palette PNG).  Tile ``i`` holds
    columns ``[i * tile_width, (i + 1) * tile_width)``; column ``c`` covers
    ``[c, c + 1) / px_per_second`` seconds.  Columns past the end of the audio use the darkest
    colour.  Tiles are built in a hidden sibling folder that replaces ``out_dir`` when complete,
    so readers never see a half-written set.
    """
    lut = magma_lut()
    palette = lut.reshape(-1).tobytes()
    stat = wav_path.stat()
    work = temp_sibling(out_dir, "render")
    # No parents=True: if the song was deleted meanwhile, fail instead of re-creating its folder.
    work.mkdir()
    try:
        with sf.SoundFile(str(wav_path)) as f:
            if f.samplerate != params.sample_rate:
                raise MediaError(f"{wav_path.name}: expected {params.sample_rate} Hz, got {f.samplerate} Hz")
            meta = expected_meta(int(f.frames), params)
            total_cols = math.ceil(f.frames / params.hop)
            chunk = 512
            for t in range(meta.tiles):
                if token is not None:
                    token.check()
                img = np.zeros((params.height, params.tile_width), dtype=np.uint8)
                c_tile = t * params.tile_width
                n_real = min(params.tile_width, max(0, total_cols - c_tile))
                for c in range(0, n_real, chunk):
                    n = min(chunk, n_real - c)
                    img[:, c : c + n] = power_to_index(spectrogram_columns(f, c_tile + c, n, params), params)
                tile = Image.frombytes("P", (params.tile_width, params.height), img.tobytes())
                tile.putpalette(palette)
                buf = io.BytesIO()
                tile.save(buf, format="PNG", compress_level=6)
                (work / f"{t}.png").write_bytes(buf.getvalue())
                if progress is not None:
                    progress((t + 1) / meta.tiles, None)
        doc = meta.model_dump()
        doc["render"] = {
            **params.render_info(),
            "source_size": stat.st_size,
            "source_mtime_ns": stat.st_mtime_ns,
        }
        atomic_write_text(work / "meta.json", json.dumps(doc, indent=1), fsync=False)
        old = temp_sibling(out_dir, "old")
        if out_dir.exists():
            os.replace(out_dir, old)
        os.replace(work, out_dir)
        rmtree(old)
        return meta
    except BaseException:
        rmtree(work)
        raise


def read_spectrogram_meta(out_dir: Path, wav_path: Path, params: SpectrogramParams = DEFAULT_SPECTROGRAM
                          ) -> SpectrogramMeta | None:
    """The stored meta when the tiles are complete and current for ``wav_path`` and ``params``."""
    try:
        doc = json.loads((out_dir / "meta.json").read_bytes())
        render = doc.pop("render", None) or {}
        meta = SpectrogramMeta.model_validate(doc)
        stat = wav_path.stat()
    except (OSError, ValueError):
        return None
    current = {**params.render_info(), "source_size": stat.st_size, "source_mtime_ns": stat.st_mtime_ns}
    if render != current:
        return None
    return meta


# --------------------------------------------------------------------------- #
# On-demand derived media
# --------------------------------------------------------------------------- #


class DerivedMedia:
    """Creates peaks and spectrograms when missing or stale, one at a time per (song, name).

    The ingest stage writes the mix's files eagerly; stems get theirs lazily on first request.
    The job runner and API share one instance so they never render the same thing twice.
    """

    def __init__(self, params: SpectrogramParams = DEFAULT_SPECTROGRAM) -> None:
        self.params = params
        self._locks: dict[tuple[str, str, str], threading.Lock] = {}
        self._guard = threading.Lock()

    def lock(self, paths: SongPaths, kind: str, name: str) -> threading.Lock:
        key = (str(paths.root), kind, name)
        with self._guard:
            return self._locks.setdefault(key, threading.Lock())

    @staticmethod
    def source(paths: SongPaths, name: str) -> Path:
        return paths.audio if name == "mix" else paths.stem(name)

    def peaks_path(self, paths: SongPaths, name: str, *, force: bool = False) -> Path:
        """Path of an up-to-date ``peaks/<name>.json`` (computing it if needed)."""
        src = self.source(paths, name)
        dst = paths.peaks(name)
        with self.lock(paths, "peaks", name):
            if not src.is_file():
                raise FileNotFoundError(src)
            if force or not dst.is_file() or dst.stat().st_mtime_ns < src.stat().st_mtime_ns:
                paths.peaks_dir.mkdir(exist_ok=True)
                write_peaks(src, dst)
        return dst

    def spectrogram_meta(
        self,
        paths: SongPaths,
        name: str,
        *,
        force: bool = False,
        token: CancelToken | None = None,
        progress: ProgressFn | None = None,
    ) -> SpectrogramMeta:
        """Meta of up-to-date tiles for ``name`` (rendering them if needed)."""
        src = self.source(paths, name)
        out_dir = paths.spectrogram(name)
        with self.lock(paths, "spectrogram", name):
            if not src.is_file():
                raise FileNotFoundError(src)
            if not force:
                meta = read_spectrogram_meta(out_dir, src, self.params)
                if meta is not None:
                    return meta
            paths.spectrogram_root.mkdir(exist_ok=True)
            log.info("Rendering spectrogram %s/%s", paths.root.name, name)
            return render_spectrogram(src, out_dir, params=self.params, token=token, progress=progress)

    def invalidate(self, paths: SongPaths, name: str) -> None:
        """Forget derived media of one source (e.g. a stem that was re-separated or removed)."""
        with self.lock(paths, "peaks", name):
            unlink_quiet(paths.peaks(name))
        with self.lock(paths, "spectrogram", name):
            rmtree(paths.spectrogram(name))
