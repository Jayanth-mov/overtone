from __future__ import annotations

import numpy as np
import pytest

from overtone_harmony import chords as chords_mod
from overtone_harmony.decode import (FrameScores, Segment, beat_units, decode, frame_units, integrate, merge_repeats,
                                     viterbi)


def _scores(labels: list[str], seq: list[int], hop: float = 0.1, strength: float = 4.0, noise: float = 0.0,
            seed: int = 0) -> FrameScores:
    """Frames whose best label follows ``seq`` (one entry per frame)."""
    rng = np.random.default_rng(seed)
    v = len(labels)
    logits = np.full((len(seq), v), -strength) + noise * rng.standard_normal((len(seq), v))
    logits[np.arange(len(seq)), seq] = 0.0
    logpost = logits - np.log(np.exp(logits).sum(axis=1, keepdims=True))
    times = np.arange(len(seq)) * hop
    return FrameScores(labels, times, logpost, logpost, hop, "test")


def test_viterbi_penalty_removes_flicker():
    em = np.zeros((10, 2))
    em[:, 0] = 0.0
    em[:, 1] = -1.0
    em[4, :] = [-1.0, 0.0]  # a one-frame blip of state 1
    assert list(viterbi(em, np.zeros(10))) == [0, 0, 0, 0, 1, 0, 0, 0, 0, 0]
    assert list(viterbi(em, np.full(10, 3.0))) == [0] * 10


def test_integrate_counts_frames_and_partial_overlaps():
    times = np.arange(10) * 0.1  # frames centred on 0.0 .. 0.9, each 0.1 s wide
    ones = np.ones((10, 1))
    out = integrate(times, 0.1, ones, np.array([0.0, 0.5, 1.0]))
    # [0, 0.5]: half of frame 0 + frames 1-4 + half of frame 5 = 5 frames; [0.5, 1.0]: 4.5 frames (data ends at 0.95)
    assert out[:, 0] == pytest.approx([5.0, 4.5])
    vals = np.arange(10, dtype=float)[:, None]
    assert integrate(times, 0.1, vals, np.array([0.2, 0.3]))[0, 0] == pytest.approx(0.5 * 2 + 0.5 * 3)


def test_beat_units_cover_the_file_and_mark_downbeats():
    beats = [1.0 + 0.5 * k for k in range(16)]  # 1.0 .. 8.5
    downbeats = beats[::4]
    units = beat_units(beats, downbeats, duration=10.0, beat_penalty=5.0, downbeat_penalty=2.0)
    assert units is not None
    b = units.bounds
    assert b[0] == 0.0 and b[-1] == 10.0
    assert np.all(np.diff(b) > 0)
    # the grid is extended backwards (0.5) and forwards (9.0, 9.5) at the beat period
    assert 0.5 in b and 9.0 in b and 9.5 in b
    for db in downbeats:
        u = int(np.flatnonzero(np.isclose(b[:-1], db))[0])
        assert units.penalty[u] == 2.0
    assert units.penalty[0] == 0.0
    assert set(np.round(units.penalty[1:], 6)) == {2.0, 5.0}


def test_beat_units_fill_gaps_and_drop_slivers():
    beats = [0.6, 1.1, 1.6, 4.6, 5.1]  # a 3 s gap without beats
    units = beat_units(beats, [], duration=5.3, beat_penalty=1.0, downbeat_penalty=1.0)
    b = units.bounds
    widths = np.diff(b)
    assert widths.max() <= 0.75 + 1e-9  # the gap is subdivided into ~beat-sized units
    assert widths.min() >= 0.25 - 1e-9  # no sub-half-beat slivers at either end
    assert b[0] == 0.0 and b[-1] == 5.3


def test_beat_units_need_two_beats():
    assert beat_units([1.0], [], 10.0, 1.0, 1.0) is None
    assert beat_units([], [], 10.0, 1.0, 1.0) is None
    assert beat_units([float("nan"), 12.0], [], 10.0, 1.0, 1.0) is None


def test_beat_synchronous_decoding_changes_only_on_beats():
    labels = ["N", "C:maj", "G:maj"]
    # 0.1 s frames: C until 2.03 s, a G blip at 1.2 s, then G
    seq = [1] * 20 + [2] * 30
    seq[12] = 2
    scores = _scores(labels, seq, noise=0.3)
    beats = [0.5 * k for k in range(1, 10)]
    units = beat_units(beats, [], 5.0, beat_penalty=3.0, downbeat_penalty=3.0)
    segs = decode(scores, units)
    assert [s.label for s in segs] == ["C:maj", "G:maj"]
    assert segs[0].start == 0.0 and segs[-1].end == 5.0
    assert segs[1].start in beats  # the change sits on a beat
    assert 0.8 < segs[0].confidence <= 1.0


def test_frame_level_decoding_and_confidence():
    labels = ["N", "A:min"]
    seq = [0] * 5 + [1] * 25
    scores = _scores(labels, seq, strength=3.0)
    units = frame_units(scores.times, scores.hop_s, 3.0, penalty=2.0)
    segs = decode(scores, units)
    assert [s.label for s in segs] == ["N", "A:min"]
    assert segs[1].start == pytest.approx(0.45)  # half-way between the frames at 0.4 and 0.5 s
    assert all(0.0 <= s.confidence <= 1.0 for s in segs)


def test_vocabulary_entries_with_the_same_label_share_probability():
    labels = ["N", "C:maj", "C:maj"]  # e.g. two dictionary entries that normalise alike
    logpost = np.log(np.array([[0.1, 0.45, 0.45]] * 10))
    scores = FrameScores(labels, np.arange(10) * 0.1, logpost, logpost, 0.1, "test")
    segs = decode(scores, frame_units(scores.times, 0.1, 1.0, 1.0))
    assert len(segs) == 1 and segs[0].label == "C:maj"
    assert segs[0].confidence == pytest.approx(0.9, abs=1e-6)


def test_merge_and_finalize():
    segs = [Segment(0.0, 1.0, "C:maj", 0.8), Segment(1.0, 2.0, "C:maj", 0.4), Segment(2.0, 2.00001, "G:maj", 0.9),
            Segment(2.00001, 3.33333333, "A:min", 0.5)]
    merged = merge_repeats(segs)
    assert [s.label for s in merged] == ["C:maj", "G:maj", "A:min"]
    assert merged[0].confidence == pytest.approx(0.6)
    out = chords_mod.finalize(segs, 3.33333333)
    assert out[0]["start"] == 0.0 and out[-1]["end"] == round(3.33333333, 4)
    assert all(a["end"] == b["start"] for a, b in zip(out, out[1:]))
    assert all(c["end"] > c["start"] for c in out)
    assert all(a["label"] != b["label"] for a, b in zip(out, out[1:]))


def test_finalize_weights_confidence_when_a_vanished_sliver_rejoins_its_neighbours():
    # A 30 µs G between two C segments disappears in 0.1 ms rounding; the two C segments become
    # one, whose confidence must be the duration-weighted mean (not the first one's).
    segs = [Segment(0.0, 10.0, "C:maj", 0.9), Segment(10.0, 10.00003, "G:maj", 0.1),
            Segment(10.00003, 12.0, "C:maj", 0.3)]
    out = chords_mod.finalize(segs, 12.0)
    assert [c["label"] for c in out] == ["C:maj"]
    assert out[0]["start"] == 0.0 and out[0]["end"] == 12.0
    assert out[0]["confidence"] == pytest.approx((0.9 * 10 + 0.3 * 2) / 12, abs=1e-3)


def test_finalize_edge_cases():
    # segments that do not start at 0 / end at the duration are stretched to cover the file
    out = chords_mod.finalize([Segment(0.2, 1.0, "N", 0.5), Segment(1.0, 1.9, "A:min", 0.7)], 2.0)
    assert out[0]["start"] == 0.0 and out[-1]["end"] == 2.0
    # a last segment that vanishes in rounding leaves the previous one ending at the duration
    out = chords_mod.finalize([Segment(0.0, 12.0, "C:maj", 0.8), Segment(12.0, 12.00002, "G:maj", 0.4)], 12.00002)
    assert out == [{"start": 0.0, "end": 12.0, "label": "C:maj", "confidence": 0.8}]
    assert chords_mod.finalize([], 3.0) == []


def _reference_confidence(scores, starts, ends, labels):
    """The straightforward per-segment computation (one integral per segment)."""
    post = np.exp(scores.logpost)
    out = []
    for s, e, lab in zip(starts, ends, labels):
        col = post[:, [i for i, x in enumerate(scores.labels) if x == lab]].sum(axis=1, keepdims=True)
        b = np.array([s, e])
        mass = integrate(scores.times, scores.hop_s, col, b)[0, 0]
        frames = integrate(scores.times, scores.hop_s, np.ones_like(col), b)[0, 0]
        out.append(mass / frames if frames > 1e-6 else col[int(np.argmin(np.abs(scores.times - (s + e) / 2))), 0])
    return np.clip(out, 0, 1)


def test_segment_confidence_matches_the_per_segment_reference():
    from overtone_harmony.decode import segment_confidence

    labels = ["N", "C:maj", "G:maj", "C:maj", "A:min"]
    rng = np.random.default_rng(3)
    seq = rng.integers(0, len(labels), 200)
    scores = _scores(labels, list(seq), hop=0.05, strength=2.0, noise=0.5)
    bounds = np.concatenate([[0.0], np.sort(rng.uniform(0.01, 9.9, 30)), [10.6]])  # last one beyond the frames
    seg_labels = [labels[i] for i in rng.integers(1, len(labels), len(bounds) - 1)]
    got = segment_confidence(scores, bounds[:-1], bounds[1:], seg_labels)
    want = _reference_confidence(scores, bounds[:-1], bounds[1:], seg_labels)
    assert got == pytest.approx(want, abs=1e-9)
    # a segment entirely after the analysed frames takes the nearest frame's posterior
    tail = segment_confidence(scores, np.array([10.2]), np.array([10.6]), ["G:maj"])
    assert tail[0] == pytest.approx(np.exp(scores.logpost[-1, 2]), abs=1e-9)


def test_average_scores_pools_two_renderings_and_renormalises():
    labels = ["N", "C:maj", "G:maj"]
    a = _scores(labels, [1] * 12, strength=3.0)
    b = _scores(labels, [2] * 10, strength=1.0)  # e.g. the stems, two frames shorter
    avg = chords_mod.average_scores(a, b)
    assert len(avg.times) == 10 and avg.loglik.shape == (10, 3)
    assert np.allclose(np.exp(avg.logpost).sum(axis=1), 1.0)
    # the confident rendering wins the pooled vote
    assert np.all(avg.logpost.argmax(axis=1) == 1)


def test_select_source(workdir):
    stems = workdir / "stems"
    stems.mkdir()
    assert chords_mod.select_source("auto", None) == "mix"
    assert chords_mod.select_source("auto", stems) == "mix"  # no stems inside
    (stems / "vocals.wav").write_bytes(b"")
    assert chords_mod.select_source("auto", stems) == "mix"  # vocals are not a harmonic stem
    (stems / "bass.wav").write_bytes(b"")
    assert chords_mod.select_source("auto", stems) == chords_mod.AUTO_SOURCE_WITH_STEMS == "mix"
    assert chords_mod.select_source("stems", stems) == "stems"
    assert chords_mod.select_source("both", None) == "both"
