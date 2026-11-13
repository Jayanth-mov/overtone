from __future__ import annotations

import hashlib
from dataclasses import replace

import numpy as np
import pytest
import soundfile as sf

from overtone_harmony import audio, weights


def test_registry_is_consistent():
    names = {(w.model, w.name) for w in weights.WEIGHTS}
    assert len(names) == len(weights.WEIGHTS)
    assert {w.model for w in weights.WEIGHTS} == set(weights.MODEL_NAMES)
    for w in weights.WEIGHTS:
        assert w.url.startswith("https://raw.githubusercontent.com/")
        assert len(w.sha256) == 64 and w.size > 1_000_000
    assert len(weights.weight_files("ismir2019")) == 5
    with pytest.raises(ValueError):
        weights.weight_files("nope")


def test_download_verifies_hash_and_size(workdir):
    payload = b"overtone" * 1000
    src = workdir / "src.bin"
    src.write_bytes(payload)
    good = weights.WeightFile("btc", "w.bin", src.as_uri(), hashlib.sha256(payload).hexdigest(), len(payload))
    dest = workdir / "models" / "w.bin"
    seen = []
    weights.download(good, dest, seen.append, retries=1)
    assert dest.read_bytes() == payload and sum(seen) == len(payload)
    assert weights.is_valid(dest, good)
    assert not (dest.parent / "w.bin.part").exists()

    bad_hash = replace(good, sha256="0" * 64)
    with pytest.raises(OSError, match="SHA-256"):
        weights.download(bad_hash, workdir / "models" / "x.bin", retries=1)
    assert not (workdir / "models" / "x.bin").exists()
    assert not (workdir / "models" / "x.bin.part").exists()
    bad_size = replace(good, size=len(payload) + 1)
    with pytest.raises(OSError, match="size"):
        weights.download(bad_size, workdir / "models" / "y.bin", retries=1)


def test_require_reports_missing_weights(workdir):
    with pytest.raises(weights.WeightsMissing, match="setup"):
        weights.require(workdir, "btc")


def test_harmonic_stems_are_summed_and_length_matched(workdir):
    sr = 44100
    n = sr  # one second
    t = np.arange(n) / sr
    stems = workdir / "stems"
    stems.mkdir()
    sf.write(str(stems / "bass.wav"), np.stack([np.sin(2 * np.pi * 55 * t)] * 2, axis=1) * 0.25, sr)
    sf.write(str(stems / "piano.wav"), (np.sin(2 * np.pi * 440 * t[: n - 100]) * 0.25)[:, None], sr)  # short, mono
    sf.write(str(stems / "vocals.wav"), np.ones((n, 2)) * 0.5, sr)  # must be ignored
    (stems / "._bass.wav").write_bytes(b"\x00AppleDouble")  # exFAT litter must be ignored
    warnings = []
    src = audio.load_harmonic_stems(stems, 22050, (n, sr), warnings.append)
    assert src is not None and src.name == "stems"
    assert src.description == "bass+piano stems"
    assert len(src.y) == pytest.approx(n / 2, abs=2)
    assert any("piano" in w for w in warnings)
    assert np.abs(src.y).max() < 0.6  # vocals (DC 0.5) were not added
    assert audio.stem_paths(stems).keys() == {"vocals", "bass", "piano"}
    assert audio.load_harmonic_stems(workdir, 22050, (n, sr), warnings.append) is None


def test_read_audio_formats(workdir):
    sr = 48000
    y = (0.1 * np.sin(2 * np.pi * 440 * np.arange(sr) / sr)).astype(np.float32)
    sf.write(str(workdir / "a.flac"), y, sr, subtype="PCM_24")
    mono = audio.load_mono(workdir / "a.flac", 22050)
    assert len(mono) == pytest.approx(22050, abs=2)
    assert audio.audio_duration(workdir / "a.flac") == pytest.approx(1.0)
    with pytest.raises(audio.AudioError):
        (workdir / "junk.wav").write_bytes(b"not audio")
        audio.read_audio(workdir / "junk.wav")


def test_stems_at_another_rate_are_matched_to_the_mix_duration(workdir):
    """A 44.1 kHz mix with 48 kHz stems: lengths are compared in time, not in raw sample counts."""
    mix_sr, stem_sr = 44100, 48000
    n_mix = 2 * mix_sr  # a 2 s mix
    t = np.arange(2 * stem_sr) / stem_sr
    stems = workdir / "stems"
    stems.mkdir()
    sf.write(str(stems / "bass.wav"), (0.2 * np.sin(2 * np.pi * 55 * t))[:, None], stem_sr)  # exactly 2 s
    other = np.full(2 * stem_sr + 480, np.nan)  # 10 ms too long and full of NaN (a broken float file)
    sf.write(str(stems / "other.wav"), other[:, None].astype(np.float32), stem_sr, subtype="FLOAT")
    warnings = []
    src = audio.load_harmonic_stems(stems, 22050, (n_mix, mix_sr), warnings.append)
    assert src is not None
    assert len(src.y) == pytest.approx(2 * 22050, abs=2)
    assert np.all(np.isfinite(src.y))
    # Only the over-long stem is reported; the 48 kHz bass has exactly the mix's duration.
    assert len(warnings) == 1 and "other" in warnings[0]


def test_audio_info(workdir):
    path = workdir / "a.wav"
    sf.write(str(path), np.zeros((1234, 2), dtype=np.float32), 32000)
    assert audio.audio_info(path) == (1234, 32000)
    (workdir / "junk.wav").write_bytes(b"not audio")
    assert audio.audio_info(workdir / "junk.wav") is None
