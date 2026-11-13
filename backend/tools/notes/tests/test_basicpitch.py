"""Basic Pitch windowing, frame times, and the note decoder (including parity with upstream)."""

from __future__ import annotations

import sys
import types

import numpy as np
import pytest

from overtone_notes import weights
from overtone_notes.basicpitch import (
    FFT_HOP,
    KEEP_FRAMES,
    SAMPLE_RATE,
    WINDOW_HOP,
    BasicPitchModel,
    DecodeParams,
    Posteriorgram,
    decode_notes,
    frame_times,
)


def make_pg(n_frames: int = 400) -> tuple[np.ndarray, np.ndarray]:
    return np.zeros((n_frames, 88), dtype=np.float32), np.zeros((n_frames, 88), dtype=np.float32)


def add_note(frames, onsets, midi, t0, t1, level=0.8, onset=0.9):
    col = midi - 21
    frames[t0:t1, col] = level
    onsets[t0 - 1, col] = onset * 0.5
    onsets[t0, col] = onset
    onsets[t0 + 1, col] = onset * 0.5


def pg_of(frames, onsets) -> Posteriorgram:
    return Posteriorgram(frames, onsets, frame_times(frames.shape[0]))


def test_frame_times_follow_the_windowing():
    t = frame_times(3 * KEEP_FRAMES)
    hop = FFT_HOP / SAMPLE_RATE
    assert t[0] == 0.0
    assert np.allclose(np.diff(t[:KEEP_FRAMES]), hop)
    # Each window contributes 142 frames (36 352 samples) but advances only 36 164 samples.
    assert t[KEEP_FRAMES] == pytest.approx(WINDOW_HOP / SAMPLE_RATE)
    assert t[2 * KEEP_FRAMES] == pytest.approx(2 * WINDOW_HOP / SAMPLE_RATE)
    assert np.all(np.diff(t) > 0)


def test_decode_single_note():
    frames, onsets = make_pg()
    add_note(frames, onsets, 45, 100, 160)
    events = decode_notes(pg_of(frames, onsets), DecodeParams())
    assert len(events) == 1
    e = events[0]
    assert (e.start_frame, e.end_frame, e.midi, e.has_onset) == (100, 160, 45, True)
    assert e.amplitude == pytest.approx(0.8)
    assert e.onset_strength == pytest.approx(0.9)


def test_decode_respects_min_length_and_range():
    frames, onsets = make_pg()
    add_note(frames, onsets, 45, 100, 108)  # 8 frames: shorter than min_note_frames=11
    add_note(frames, onsets, 90, 200, 260)  # above max_midi
    add_note(frames, onsets, 50, 300, 360)
    events = decode_notes(pg_of(frames, onsets), DecodeParams(max_midi=80, melodia_trick=False))
    assert [(e.midi, e.start_frame) for e in events] == [(50, 300)]


def test_melodia_trick_finds_notes_without_onsets():
    frames, onsets = make_pg()
    frames[50:120, 60 - 21] = 0.7  # no onset peak at all
    with_trick = decode_notes(pg_of(frames, onsets), DecodeParams(melodia_trick=True))
    without = decode_notes(pg_of(frames, onsets), DecodeParams(melodia_trick=False))
    assert without == []
    assert len(with_trick) == 1 and with_trick[0].midi == 60 and not with_trick[0].has_onset


def test_double_onset_bump_is_merged_and_real_repeats_are_not():
    frames, onsets = make_pg()
    col = 38 - 21
    frames[100:200, col] = 0.8
    # Broad double bump (no dip): one note that starts at the first peak.
    onsets[98:112, col] = [0.6, 0.75, 0.81, 0.80, 0.77, 0.72, 0.70, 0.67, 0.68, 0.67, 0.6, 0.5, 0.4, 0.3]
    merged = decode_notes(pg_of(frames, onsets), DecodeParams(merge_peak_frames=8, melodia_trick=False))
    upstream = decode_notes(pg_of(frames, onsets), DecodeParams(merge_peak_frames=0, melodia_trick=False))
    assert [e.start_frame for e in merged] == [100]
    assert [e.start_frame for e in upstream] == [106]  # upstream keeps only the late bump's note
    # A clear dip between the peaks: two notes.
    frames2, onsets2 = make_pg()
    frames2[100:200, col] = 0.8
    onsets2[99:110, col] = [0.5, 0.9, 0.5, 0.1, 0.05, 0.1, 0.5, 0.9, 0.5, 0.1, 0.0]
    repeated = decode_notes(pg_of(frames2, onsets2), DecodeParams(merge_peak_frames=8, min_note_frames=2,
                                                                  melodia_trick=False))
    assert [e.start_frame for e in repeated] == [100, 106]


def _upstream_note_creation():
    """Import basic_pitch.note_creation with tiny stand-ins for librosa/resampy (not installed)."""
    stub = types.ModuleType("librosa")
    stub.hz_to_midi = lambda f: 12.0 * (np.log2(np.asarray(f, dtype=float)) - np.log2(440.0)) + 69.0
    stub.midi_to_hz = lambda m: 440.0 * 2.0 ** ((np.asarray(m, dtype=float) - 69.0) / 12.0)
    stub.core = types.SimpleNamespace(frames_to_time=lambda f, sr, hop_length: np.asarray(f) * hop_length / sr)
    saved = {k: sys.modules.get(k) for k in ("librosa", "resampy")}
    sys.modules["librosa"] = stub
    sys.modules["resampy"] = types.ModuleType("resampy")
    try:
        import importlib

        return importlib.import_module("basic_pitch.note_creation")
    finally:
        for k, v in saved.items():
            if v is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = v


def _random_posteriorgram(seed: int, n_frames: int = 700) -> tuple[np.ndarray, np.ndarray]:
    from scipy.ndimage import gaussian_filter

    rng = np.random.default_rng(seed)
    frames = gaussian_filter(rng.random((n_frames, 88)), sigma=(2.0, 0.8)).astype(np.float32) * 0.5
    onsets = gaussian_filter(rng.random((n_frames, 88)), sigma=(1.0, 0.8)).astype(np.float32) * 0.5
    for _ in range(40):
        p = int(rng.integers(0, 88))
        a = int(rng.integers(2, n_frames - 60))
        b = a + int(rng.integers(5, 50))
        frames[a:b, p] += rng.uniform(0.3, 0.6)
        onsets[a, p] += rng.uniform(0.3, 0.6)
    return np.clip(frames, 0, 1), np.clip(onsets, 0, 1)


@pytest.mark.parametrize("seed", [0, 1, 2])
@pytest.mark.parametrize("infer,melodia,lo,hi", [(True, True, 21, 108), (False, True, 23, 67),
                                                 (True, False, 38, 88), (False, False, 21, 108)])
def test_decoder_matches_upstream(seed, infer, melodia, lo, hi):
    nc = _upstream_note_creation()
    frames, onsets = _random_posteriorgram(seed)
    to_hz = lambda m: 440.0 * 2 ** ((m - 69) / 12)  # noqa: E731
    # Upstream zeroes pitch bins >= round(hz_to_midi(max_freq) - 21) and < round(hz_to_midi(min_freq) - 21).
    ref = nc.output_to_notes_polyphonic(frames.copy(), onsets.copy(), onset_thresh=0.5, frame_thresh=0.3,
                                        min_note_len=11, infer_onsets=infer, max_freq=to_hz(hi + 1),
                                        min_freq=to_hz(lo), melodia_trick=melodia)
    ours = decode_notes(pg_of(frames, onsets), DecodeParams(min_midi=lo, max_midi=hi, infer_onsets=infer,
                                                            melodia_trick=melodia))
    ref_set = sorted((int(s), int(e), int(p), round(float(a), 5)) for s, e, p, a in ref)
    our_set = sorted((e.start_frame, e.end_frame, e.midi, round(e.amplitude, 5)) for e in ours)
    assert len(ref_set) > 5
    assert our_set == ref_set


def test_onnx_model_runs_on_silence_and_a_tone():
    model = BasicPitchModel(weights.resolve(weights.BASIC_PITCH_ONNX, None))
    silence = model.predict(np.zeros(SAMPLE_RATE * 3, dtype=np.float32))
    assert silence.frames.shape[1] == 88 and silence.frames.max() < 0.3
    assert silence.times[-1] < 3.0
    t = np.arange(SAMPLE_RATE * 3) / SAMPLE_RATE
    tone = (0.3 * np.sin(2 * np.pi * 220.0 * t)).astype(np.float32)  # A3 = MIDI 57
    pg = model.predict(tone)
    assert int(np.argmax(pg.frames[50:200].mean(axis=0))) + 21 == 57
