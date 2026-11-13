"""Input decoding/conforming and the streaming PCM16 stem writer."""

from __future__ import annotations

import numpy as np
import pytest
import soundfile as sf

from overtone_separate.audio import AudioError, StemWriter, float_to_pcm16, load_input


def _write(path, data: np.ndarray, rate: int = 44100, subtype: str = "PCM_16") -> None:
    sf.write(str(path), data, rate, subtype=subtype)


def test_stereo_44k_is_read_unchanged(work_dir) -> None:
    rng = np.random.default_rng(0)
    pcm = rng.integers(-30000, 30000, size=(12_345, 2), dtype=np.int16)
    _write(work_dir / "a.wav", pcm)
    audio = load_input(work_dir / "a.wav")
    assert audio.samples.shape == (2, 12_345) and audio.samples.dtype == np.float32
    np.testing.assert_array_equal(audio.samples, pcm.T / 32768.0)
    assert audio.notes == [] and audio.source_rate == 44100


def test_mono_is_copied_to_both_channels(work_dir) -> None:
    x = np.linspace(-0.5, 0.5, 4410, dtype=np.float32)
    _write(work_dir / "m.wav", x, subtype="FLOAT")
    audio = load_input(work_dir / "m.wav")
    np.testing.assert_array_equal(audio.samples[0], audio.samples[1])
    np.testing.assert_allclose(audio.samples[0], x)
    assert any("mono" in n for n in audio.notes)


def test_multichannel_keeps_first_two(work_dir) -> None:
    x = np.stack([np.full(100, v, np.float32) for v in (0.1, 0.2, 0.3, 0.4)], axis=1)
    _write(work_dir / "q.wav", x, subtype="FLOAT")
    audio = load_input(work_dir / "q.wav")
    np.testing.assert_allclose(audio.samples[:, 0], [0.1, 0.2])
    assert any("4-channel" in n for n in audio.notes)


def test_other_rates_are_resampled_to_44k(work_dir) -> None:
    t = np.arange(48_000) / 48_000
    x = (0.5 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
    _write(work_dir / "r.flac", np.stack([x, x], 1), rate=48_000)
    audio = load_input(work_dir / "r.flac")
    assert abs(audio.num_samples - 44_100) <= 1
    assert any("resampled 48000 Hz" in n for n in audio.notes)
    # Still a 440 Hz tone after resampling.
    spec = np.abs(np.fft.rfft(audio.samples[0]))
    assert abs(np.argmax(spec) * 44_100 / audio.num_samples - 440) < 2


def test_unreadable_and_missing_inputs(work_dir) -> None:
    bad = work_dir / "not-audio.wav"
    bad.write_text("this is not a wav file")
    with pytest.raises(AudioError):
        load_input(bad)
    with pytest.raises(AudioError, match="not found"):
        load_input(work_dir / "missing.wav")


def test_float_to_pcm16_round_trips_int16_and_clips() -> None:
    ints = np.arange(-32768, 32768, 7, dtype=np.int16)
    back, clipped = float_to_pcm16(ints.astype(np.float32) / 32768.0)
    np.testing.assert_array_equal(back, ints)
    assert clipped == 0
    out, clipped = float_to_pcm16(np.array([1.5, -1.5, 0.999], np.float32))
    assert list(out) == [32767, -32768, 32735] and clipped == 2


def test_stem_writer_streams_exact_pcm16_files(work_dir) -> None:
    names = ["vocals", "drums", "other"]
    n = 100_003
    writer = StemWriter(work_dir, names, n)
    rng = np.random.default_rng(1)
    full = (rng.standard_normal((3, 2, n)) * 0.2).astype(np.float32)
    full[1, 0, 10] = 1.7  # a clipped sample in drums
    for a in range(0, n, 30_000):
        writer.write(full[..., a:a + 30_000])
    paths = writer.finish()
    expected = {name: int(np.count_nonzero((np.rint(full[i] * 32768) > 32767) | (np.rint(full[i] * 32768) < -32768)))
                for i, name in enumerate(names)}
    assert writer.clipped == expected and expected["drums"] >= 1
    for i, name in enumerate(names):
        info = sf.info(str(paths[name]))
        assert (info.samplerate, info.channels, info.frames, info.subtype, info.format) == (44100, 2, n, "PCM_16",
                                                                                             "WAV")
        data, _ = sf.read(str(paths[name]), dtype="float32", always_2d=True)
        np.testing.assert_allclose(data.T, np.clip(full[i], -1, 32767 / 32768), atol=1 / 32768)
    assert not list(work_dir.glob(".*.partial"))


def test_stem_writer_rejects_short_and_long_output(work_dir) -> None:
    writer = StemWriter(work_dir, ["vocals"], 10)
    writer.write(np.zeros((1, 2, 4), np.float32))
    with pytest.raises(ValueError, match="exceed"):
        writer.write(np.zeros((1, 2, 7), np.float32))
    with pytest.raises(RuntimeError, match="expected 10"):
        writer.finish()
    assert not (work_dir / "vocals.wav").exists()
    assert not [p for p in work_dir.iterdir() if p.name.endswith(".partial")]


def test_stem_writer_abort_removes_partials(work_dir) -> None:
    writer = StemWriter(work_dir, ["bass", "piano"], 1000)
    writer.write(np.zeros((2, 2, 500), np.float32))
    writer.abort()
    assert not [p for p in work_dir.iterdir() if not p.name.startswith("._")]
