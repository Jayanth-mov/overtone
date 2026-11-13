"""Ingest (ffprobe/ffmpeg), waveform peaks and spectrogram tiles."""

from __future__ import annotations

import base64
import json
import math
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from PIL import Image

from overtone import media
from overtone.config import Settings
from overtone.library import SongPaths
from overtone.procs import Cancelled, CancelToken

from .conftest import ffmpeg_encode, make_wav

S = Settings.from_env()


# --------------------------------------------------------------------------- probe + convert


def test_probe_and_convert_numpy_wav(tmp_path: Path) -> None:
    # mono, 48 kHz, 24-bit: everything about it differs from the canonical format
    src = make_wav(tmp_path / "in.wav", seconds=2.5, sr=48000, channels=1, subtype="PCM_24")
    info = media.probe(src, S.ffprobe)
    assert info.channels == 1 and info.sample_rate == 48000
    assert info.duration_s == pytest.approx(2.5, abs=0.01)
    assert info.title is None and info.artist is None

    seen: list[float] = []
    out = tmp_path / "audio.wav"
    wav = media.convert_to_wav(src, out, ffmpeg=S.ffmpeg, duration_hint=info.duration_s, channels=info.channels,
                               progress=lambda p, _m: seen.append(p))
    assert wav.canonical
    assert wav.frames == pytest.approx(2.5 * 44100, abs=2)
    snd = sf.info(str(out))
    assert (snd.samplerate, snd.channels, snd.subtype, snd.format) == (44100, 2, "PCM_16", "WAV")
    # canonical 44-byte header: "data" chunk right after a 16-byte fmt chunk, no metadata chunks
    head = out.read_bytes()[:44]
    assert head[:4] == b"RIFF" and head[8:12] == b"WAVE" and head[12:16] == b"fmt " and head[36:40] == b"data"
    data, _ = sf.read(str(out), dtype="float32")
    assert np.allclose(data[:, 0], data[:, 1])  # mono duplicated to both channels
    original, _ = sf.read(str(src), dtype="float32")
    assert abs(float(np.abs(data).max()) - float(np.abs(original).max())) < 0.01  # same level, no -3 dB
    assert seen and seen[-1] > 0.9
    assert not [p for p in tmp_path.iterdir() if ".tmp-" in p.name]


@pytest.mark.parametrize(
    ("ext", "args"),
    [
        (".mp3", ["-c:a", "libmp3lame", "-b:a", "128k"]),
        (".flac", ["-c:a", "flac"]),
        (".m4a", ["-c:a", "aac", "-b:a", "128k"]),
        (".ogg", ["-c:a", "libopus", "-b:a", "96k"]),
    ],
)
def test_ingest_compressed_formats_with_tags(tmp_path: Path, ext: str, args: list[str]) -> None:
    src = make_wav(tmp_path / "src.wav", seconds=3.0)
    tagged = ffmpeg_encode(src, tmp_path / f"song{ext}", *args, "-metadata", "title=Fake Plastic Song",
                           "-metadata", "artist=The Testers")
    info = media.probe(tagged, S.ffprobe)
    assert info.title == "Fake Plastic Song"
    assert info.artist == "The Testers"
    assert info.channels == 2
    assert info.duration_s == pytest.approx(3.0, abs=0.1)
    wav = media.convert_to_wav(tagged, tmp_path / "audio.wav", ffmpeg=S.ffmpeg, duration_hint=info.duration_s)
    assert wav.canonical
    assert wav.duration_s == pytest.approx(3.0, abs=0.08)  # encoder padding is trimmed by ffmpeg


def test_probe_rejects_non_audio(tmp_path: Path) -> None:
    junk = tmp_path / "junk.mp3"
    junk.write_bytes(b"this is not audio at all" * 100)
    with pytest.raises(media.MediaError):
        media.probe(junk, S.ffprobe)
    text = tmp_path / "notes.txt"
    text.write_text("hello")
    with pytest.raises(media.MediaError):
        media.probe(text, S.ffprobe)
    png = tmp_path / "image.png"
    Image.new("RGB", (8, 8)).save(png)
    with pytest.raises(media.MediaError, match="no audio stream"):
        media.probe(png, S.ffprobe)


def test_convert_can_be_cancelled(tmp_path: Path) -> None:
    src = make_wav(tmp_path / "in.wav", seconds=1.0)
    token = CancelToken()
    token.cancel()
    with pytest.raises(Cancelled):
        media.convert_to_wav(src, tmp_path / "audio.wav", ffmpeg=S.ffmpeg, token=token)
    assert not (tmp_path / "audio.wav").exists()


def test_conform_wav_fixes_rate_and_length(tmp_path: Path) -> None:
    src = make_wav(tmp_path / "stem.wav", seconds=2.0, sr=48000, channels=1)
    out = tmp_path / "fixed.wav"
    fixes = media.conform_wav(src, out, frames=100_000, ffmpeg=S.ffmpeg)
    assert fixes and "converted 48000 Hz/1 ch" in fixes[0]
    info = media.wav_info(out)
    assert info.canonical and info.frames == 100_000
    exact = make_wav(tmp_path / "ok.wav", seconds=1.0)
    assert media.conform_wav(exact, tmp_path / "moved.wav", frames=44100, ffmpeg=S.ffmpeg) == []
    assert not exact.exists() and media.wav_info(tmp_path / "moved.wav").frames == 44100
    float_src = make_wav(tmp_path / "f.wav", seconds=1.0, subtype="FLOAT")
    fixes = media.conform_wav(float_src, tmp_path / "f16.wav", frames=44000, ffmpeg=S.ffmpeg)
    assert "converted FLOAT to PCM_16" in fixes and media.wav_info(tmp_path / "f16.wav").frames == 44000


# --------------------------------------------------------------------------- peaks


def _decode(peaks) -> np.ndarray:  # type: ignore[no-untyped-def]
    raw = np.frombuffer(base64.b64decode(peaks.data), dtype=np.int8)
    return raw.reshape(peaks.length, peaks.channels, 2)


def test_peaks_shape_and_values(tmp_path: Path) -> None:
    n = 256 * 10 + 7  # a partial last bin
    left = np.zeros(n, dtype=np.float32)
    right = np.zeros(n, dtype=np.float32)
    left[256:512] = 0.5  # bin 1: constant +0.5 on the left only
    right[512:768] = -1.0  # bin 2: full-scale negative on the right
    right[-3:] = 0.25  # partial last bin
    path = tmp_path / "p.wav"
    sf.write(str(path), np.stack([left, right], axis=1), 44100, subtype="PCM_16")
    peaks = media.compute_peaks(path)
    assert (peaks.sample_rate, peaks.samples_per_bin, peaks.channels, peaks.length) == (44100, 256, 2, 11)
    arr = _decode(peaks)
    assert arr.shape == (11, 2, 2)
    assert (arr[0] == 0).all()  # digital silence is exactly zero
    assert tuple(arr[1, 0]) == (64, 64) and tuple(arr[1, 1]) == (0, 0)
    assert tuple(arr[2, 1]) == (-128, -128)
    assert tuple(arr[10, 1]) == (0, 32)
    assert len(base64.b64decode(peaks.data)) == 11 * 2 * 2


def test_peaks_of_real_length_signal(tmp_path: Path) -> None:
    path = make_wav(tmp_path / "s.wav", seconds=5.0, amplitude=0.9)
    peaks = media.compute_peaks(path)
    assert peaks.length == math.ceil(5.0 * 44100 / 256)
    arr = _decode(peaks)
    assert arr[..., 1].max() >= 115 and arr[..., 0].min() <= -115  # ~0.9 * 128
    assert (arr[..., 0] <= arr[..., 1]).all()


# --------------------------------------------------------------------------- spectrogram


def test_magma_palette() -> None:
    lut = media.magma_lut()
    assert lut.shape == (256, 3) and lut.dtype == np.uint8
    # reference points of matplotlib's magma table, within the fit's small error
    for i, ref in [(0, (0, 0, 4)), (64, (81, 18, 124)), (128, (183, 55, 121)), (192, (252, 137, 97)),
                   (255, (252, 253, 191))]:
        assert np.abs(lut[i].astype(int) - np.array(ref)).max() <= 6, (i, lut[i], ref)
    luminance = lut @ np.array([0.2126, 0.7152, 0.0722])
    assert (np.diff(luminance) > -1.0).all()  # perceptually monotone dark -> bright


def test_spectrogram_tiles_and_frequency_axis(tmp_path: Path) -> None:
    params = media.SpectrogramParams(tile_width=256, height=128)
    seconds = 6.0
    sr = 44100
    t = np.arange(int(seconds * sr)) / sr
    tone = (0.5 * np.sin(2 * np.pi * 1000.0 * t)).astype(np.float32)
    tone[int(3 * sr):] = 0.0  # silence in the second half
    path = tmp_path / "tone.wav"
    sf.write(str(path), np.stack([tone, tone], axis=1), sr, subtype="PCM_16")
    out = tmp_path / "spec"
    seen: list[float] = []
    meta = media.render_spectrogram(path, out, params=params, progress=lambda p, _m: seen.append(p))
    assert meta.px_per_second == 100.0 and meta.scale == "log"
    assert (meta.f_min, meta.f_max, meta.tile_width, meta.height) == (30.0, 16000.0, 256, 128)
    assert meta.tiles == math.ceil(600 / 256) == 3
    assert seen[-1] == 1.0
    files = sorted(p.name for p in out.iterdir() if not p.name.startswith("._"))
    assert files == ["0.png", "1.png", "2.png", "meta.json"]
    tile = Image.open(out / "0.png")
    assert tile.mode == "P" and tile.size == (256, 128)
    img = np.asarray(Image.open(out / "0.png").convert("RGB")).astype(int)
    idx = np.asarray(Image.open(out / "0.png"))
    # the 1 kHz tone is brightest at the row whose log-frequency band holds 1000 Hz
    lo, hi, centre = media.row_frequencies(params)
    expected_row = int(np.argmin(np.abs(np.log(centre / 1000.0))))
    loud_rows = idx[:, 50:250].mean(axis=1)
    assert abs(int(np.argmax(loud_rows)) - expected_row) <= 1
    assert lo[expected_row] <= 1000.0 <= hi[expected_row] or abs(int(np.argmax(loud_rows)) - expected_row) <= 1
    # top row is f_max, bottom row is f_min
    assert hi[0] == pytest.approx(16000.0) and lo[-1] == pytest.approx(30.0)
    # second tile: columns 256..511 = 2.56 s .. 5.12 s; silence after 3 s is the floor colour
    idx1 = np.asarray(Image.open(out / "1.png"))
    assert idx1[:, 60:].max() == 0
    # last tile is padded to the full width with the floor colour past the end (6 s = column 600)
    idx2 = np.asarray(Image.open(out / "2.png"))
    assert idx2.shape == (128, 256) and idx2[:, 600 - 512 :].max() == 0
    assert img.shape == (128, 256, 3)
    doc = json.loads((out / "meta.json").read_text())
    assert doc["render"]["version"] == params.version
    # cached meta is current only for the same source file and parameters
    assert media.read_spectrogram_meta(out, path, params) == meta
    assert media.read_spectrogram_meta(out, path, media.SpectrogramParams()) is None


def test_spectrogram_default_size_and_speed(tmp_path: Path) -> None:
    import time

    path = make_wav(tmp_path / "m.wav", seconds=30.0)
    t0 = time.monotonic()
    meta = media.render_spectrogram(path, tmp_path / "spec")
    elapsed = time.monotonic() - t0
    assert meta.tiles == math.ceil(3000 / 2048) and meta.height == 512
    assert Image.open(tmp_path / "spec" / "0.png").size == (2048, 512)
    assert elapsed < 10.0  # ~0.3 s on an M4; generous bound for a busy machine


def test_spectrogram_cancel_leaves_previous_tiles(tmp_path: Path) -> None:
    path = make_wav(tmp_path / "m.wav", seconds=2.0)
    params = media.SpectrogramParams(tile_width=64, height=32)
    out = tmp_path / "spec"
    media.render_spectrogram(path, out, params=params)
    before = sorted(p.name for p in out.iterdir())
    token = CancelToken()
    token.cancel()
    with pytest.raises(Cancelled):
        media.render_spectrogram(path, out, params=params, token=token)
    assert sorted(p.name for p in out.iterdir()) == before
    assert not [p for p in tmp_path.iterdir() if ".render-" in p.name]


def test_derived_media_is_lazy_and_cached(tmp_path: Path) -> None:
    root = tmp_path / "song"
    paths = SongPaths(root)
    root.mkdir()
    paths.ensure_dirs()
    make_wav(paths.audio, seconds=2.0)
    make_wav(paths.stem("vocals"), seconds=2.0, freq=220.0)
    derived = media.DerivedMedia(media.SpectrogramParams(tile_width=128, height=64))
    p = derived.peaks_path(paths, "vocals")
    assert p == paths.peaks("vocals") and p.is_file()
    mtime = p.stat().st_mtime_ns
    assert derived.peaks_path(paths, "vocals").stat().st_mtime_ns == mtime  # cached
    meta = derived.spectrogram_meta(paths, "vocals")
    assert meta.tiles == 2 and (paths.spectrogram("vocals") / "1.png").is_file()
    stamp = (paths.spectrogram("vocals") / "meta.json").stat().st_mtime_ns
    assert derived.spectrogram_meta(paths, "vocals") == meta
    assert (paths.spectrogram("vocals") / "meta.json").stat().st_mtime_ns == stamp  # not re-rendered
    # a new stem file makes both stale
    make_wav(paths.stem("vocals"), seconds=3.0, freq=330.0)
    assert derived.spectrogram_meta(paths, "vocals").tiles == 3
    assert media.compute_peaks(paths.stem("vocals")).length == json.loads(derived.peaks_path(paths, "vocals").read_text())["length"]
    derived.invalidate(paths, "vocals")
    assert not paths.peaks("vocals").exists() and not paths.spectrogram("vocals").exists()
    with pytest.raises(FileNotFoundError):
        derived.peaks_path(paths, "piano")


def test_render_never_recreates_a_deleted_song_folder(tmp_path: Path) -> None:
    path = make_wav(tmp_path / "m.wav", seconds=1.0)
    gone = tmp_path / "deleted-song" / "spectrogram" / "vocals"
    with pytest.raises(FileNotFoundError):
        media.render_spectrogram(path, gone, params=media.SpectrogramParams(tile_width=64, height=32))
    assert not (tmp_path / "deleted-song").exists()
