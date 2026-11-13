"""Audio input: formats, mono mix, resampling, errors."""

from __future__ import annotations

import numpy as np
import pytest
import soundfile as sf

from overtone_vocals.audio import AudioError, load_mono


def test_stereo_wav_is_mixed_and_resampled(out_dir):
    sr = 44100
    t = np.arange(sr) / sr
    left = 0.5 * np.sin(2 * np.pi * 440 * t)
    stereo = np.stack([left, np.zeros_like(left)], axis=1)
    path = out_dir / "a.wav"
    sf.write(str(path), stereo, sr, subtype="PCM_16")
    a = load_mono(path, 16000)
    assert a.sample_rate == 16000 and a.source_rate == sr and a.source_frames == sr
    assert a.duration_s == pytest.approx(1.0)
    assert len(a.samples) == pytest.approx(16000, abs=2)
    assert a.samples.dtype == np.float32
    assert np.max(np.abs(a.samples[1000:-1000])) == pytest.approx(0.25, abs=0.01)  # mean of the channels


def test_flac_at_target_rate_is_unchanged(out_dir):
    x = (0.1 * np.random.default_rng(0).standard_normal(16000)).astype(np.float32)
    path = out_dir / "b.flac"
    sf.write(str(path), x, 16000, subtype="PCM_24")
    a = load_mono(path, 16000)
    assert np.allclose(a.samples, x, atol=1e-5)


def test_errors(out_dir):
    with pytest.raises(AudioError, match="not found"):
        load_mono(out_dir / "missing.wav", 16000)
    bad = out_dir / "bad.wav"
    bad.write_bytes(b"not audio at all")
    with pytest.raises(AudioError, match="Cannot read"):
        load_mono(bad, 16000)
    empty = out_dir / "empty.wav"
    sf.write(str(empty), np.zeros((0, 2), dtype=np.int16), 44100, subtype="PCM_16")
    with pytest.raises(AudioError, match="empty"):
        load_mono(empty, 16000)
