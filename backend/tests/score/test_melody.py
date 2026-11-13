"""Melody: quantization, triplets, overlaps, fragments, confidence floor, octave repair, cents."""

from __future__ import annotations

import random

import pytest

from overtone.schema import MelodyFile, TimeSignature
from overtone.score.grid import build_grid
from overtone.score.melody import build_melody
from overtone.score.quantize import Quantizer
from overtone.score.theory import parse_key
from overtone.score.timemap import TimeMap

from .synth import tool

SPB = 0.5  # 120 BPM: 1 tick = 1.0417 ms


def setup(n_beats: int = 64, spb: float = SPB):
    beats = [i * spb for i in range(n_beats)]
    g = build_grid(beats, beats[::4], n_beats * spb)
    tm = TimeMap(g.bars, 480, TimeSignature())
    return tm, Quantizer(480, tm.total_ticks)


def melody_file(notes, f0=None) -> MelodyFile:
    f0 = f0 or {"hop_s": 0.01, "t0_s": 0.0, "hz": [], "confidence": []}
    return MelodyFile(tool=tool("vocals"), f0=f0, notes=[
        {"start": a, "end": b, "midi": m, "pitch": float(m), "confidence": c} for a, b, m, c in notes])


def run(notes, words=(), key=("C", "major"), f0=None, spb=SPB):
    tm, q = setup(spb=spb)
    out, warnings, stats = build_melody(melody_file(notes, f0), tm, q, parse_key(*key), list(words), 30.0)
    return out, warnings, stats


def tdm(out):
    return [(n.tick, n.dur, n.midi) for n in out]


def performed(pattern, spb=SPB, jitter=0.0, release=0.04, seed=3):
    """(beat, dur_beats, midi) -> raw notes in seconds with jitter and early release."""
    rng = random.Random(seed)
    out = []
    for beat, dur, midi in pattern:
        j = (rng.random() * 2 - 1) * jitter
        out.append((beat * spb + j, (beat + dur) * spb - release + j / 2, midi, 0.9))
    return out


def test_quantizes_jittered_eighths_and_sixteenths():
    pattern = [(0, 1, 60), (1, 0.5, 62), (1.5, 0.5, 64), (2, 0.25, 65), (2.25, 0.25, 64), (2.5, 0.5, 62),
               (3, 1.5, 60), (5, 0.75, 67), (5.75, 0.25, 65), (6, 2, 64)]
    out, _, _ = run(performed(pattern, jitter=0.025))
    assert tdm(out) == [(int(b * 480), int(d * 480), m) for b, d, m in pattern]


def test_rests_are_kept_and_consonant_gaps_closed():
    # 8th rest between notes is real; a 60 ms gap is a consonant.
    out, _, _ = run([(0.0, 0.44, 60, 0.9), (0.5, 0.94, 62, 0.9), (1.25, 1.94, 64, 0.9)])
    assert tdm(out) == [(0, 480, 60), (480, 480, 62), (1200, 720, 64)]


def test_early_release_snaps_to_written_end():
    # Releases 90 ms early (just under 3/4 of a 16th) still read as the written value.
    out, _, _ = run([(0.0, 0.91, 60, 0.9), (2.0, 2.91, 62, 0.9)])
    assert tdm(out) == [(0, 960, 60), (1920, 960, 62)]


def test_triplet_beat_detected_only_where_clearly_better():
    t = [(0, 1, 60), (1, 1 / 3, 62), (1 + 1 / 3, 1 / 3, 64), (1 + 2 / 3, 1 / 3, 65), (2, 0.5, 67), (2.5, 0.5, 65),
         (3, 0.25, 64), (3.25, 0.25, 62), (3.5, 0.5, 60)]
    out, _, _ = run(performed(t, jitter=0.012))
    assert tdm(out) == [(0, 480, 60), (480, 160, 62), (640, 160, 64), (800, 160, 65), (960, 240, 67),
                        (1200, 240, 65), (1440, 120, 64), (1560, 120, 62), (1680, 240, 60)]


def test_straight_sixteenths_are_not_mistaken_for_triplets():
    # 16ths sung a bit late/early (up to 25 ms) must stay 16ths.
    pattern = [(b + k * 0.25, 0.25, 60 + k) for b in range(8) for k in range(4)]
    out, _, _ = run(performed(pattern, jitter=0.025, release=0.02))
    assert all(n.tick % 120 == 0 and n.dur == 120 for n in out)
    assert len(out) == 32


def test_overlaps_and_collisions_are_resolved():
    raw = [(0.0, 0.8, 60, 0.9), (0.5, 1.0, 62, 0.9),  # overlapping in the input
           (1.5, 1.7, 64, 0.9), (1.53, 1.95, 65, 0.9),  # same 16th after snapping: pushed to the next one
           (3.0, 3.06, 67, 0.4), (3.01, 3.4, 69, 0.95)]  # collision where the stronger note wins
    out, _, stats = run(raw)
    ticks = tdm(out)
    assert ticks[:4] == [(0, 480, 60), (480, 480, 62), (1440, 120, 64), (1560, 360, 65)]
    assert ticks[4][2] == 69
    for a, b in zip(out, out[1:]):
        assert a.tick + a.dur <= b.tick
    assert all(n.dur >= 120 for n in out)


def test_fragment_merging_respects_words():
    # A 20 ms voicing dropout inside one sung note: merged.
    out, _, stats = run([(0.0, 0.48, 60, 0.9), (0.5, 0.95, 60, 0.9)])
    assert tdm(out) == [(0, 960, 60)] and stats.merged == 1
    # The same gap where a lyric word starts: a re-articulated syllable, kept apart.
    out, _, _ = run([(0.0, 0.48, 60, 0.9), (0.5, 0.95, 60, 0.9)], words=[0.0, 0.5])
    assert tdm(out) == [(0, 480, 60), (480, 480, 60)]
    # A real articulation gap (60 ms) between repeated notes: kept apart even without lyrics.
    out, _, _ = run([(0.0, 0.44, 60, 0.9), (0.5, 0.95, 60, 0.9)])
    assert len(out) == 2


def test_confidence_floor_and_short_notes():
    out, warnings, stats = run([(0.0, 0.5, 60, 0.9), (0.5, 1.0, 62, 0.1), (1.0, 1.02, 64, 0.9),
                                (1.5, 2.0, 120, 0.9), (2.0, 2.5, 65, 0.9)])
    assert [n.midi for n in out] == [60, 65]
    assert stats.low_confidence == 1 and stats.too_short == 1
    out, warnings, _ = run([(i * 0.5, i * 0.5 + 0.4, 60, 0.1) for i in range(10)] + [(6.0, 6.5, 60, 0.9)])
    assert any("low confidence" in w for w in warnings)


def test_octave_jump_repair():
    # An isolated note an octave above both neighbours is a pitch-tracking error.
    line = [(0, 0.5, 64), (0.5, 0.5, 65), (1, 0.5, 79), (1.5, 0.5, 65), (2, 1, 64)]
    out, _, stats = run(performed(line))
    assert [n.midi for n in out] == [64, 65, 67, 65, 64]
    assert stats.octave_fixes == 1
    # A deliberate leap at a phrase start (no neighbour before) is left alone.
    leap = [(0, 1, 60), (1, 1, 72), (2, 1, 71), (3, 1, 67)]
    out, _, stats = run(performed(leap))
    assert [n.midi for n in out] == [60, 72, 71, 67] and stats.octave_fixes == 0


def test_harmonic_error_uses_the_key():
    # B4 tracked at its 3rd harmonic (F#6 = 90, an octave and a fifth up), between A4s.
    line = [(0, 0.5, 72), (0.5, 0.5, 69), (1, 0.5, 90), (1.5, 0.5, 69), (2, 1, 72)]
    out, _, stats = run(performed(line), key=("C", "major"))
    assert out[2].midi == 71 and stats.octave_fixes == 1  # F# is foreign to C major: back to B4
    out, _, _ = run(performed(line), key=("G", "major"))
    assert out[2].midi == 66  # F# belongs to G major: only octave shifts are considered


def test_cents_from_f0_track():
    hop = 0.01
    hz = [0.0] * 200
    conf = [0.0] * 200
    for k in range(10, 90):  # 0.1 - 0.9 s at A4 + 20 cents
        hz[k] = 440.0 * 2 ** (20 / 1200)
        conf[k] = 0.9
    out, _, _ = run([(0.1, 0.9, 69, 0.9)], f0={"hop_s": hop, "t0_s": 0.0, "hz": hz, "confidence": conf})
    assert out[0].cents == pytest.approx(20.0, abs=0.5)
    out, _, _ = run([(0.1, 0.9, 69, 0.9)])  # no f0: from the note's fractional pitch (= midi here)
    assert out[0].cents == 0.0


def test_performed_seconds_are_kept():
    out, _, _ = run([(0.013, 0.47, 60, 0.9)])
    assert (out[0].start_s, out[0].end_s) == (0.013, 0.47)
    assert out[0].tick == 0


def test_tempo_drift_quantizes_against_the_beats():
    beats = [0.0]
    for i in range(80):
        beats.append(beats[-1] + 0.5 * 1.004 ** i)
    g = build_grid(beats, beats[::4], beats[-1] + 0.5)
    tm = TimeMap(g.bars, 480, TimeSignature())
    q = Quantizer(480, tm.total_ticks)
    notes = [(beats[b] + 0.01, beats[b + 1] - 0.04, 60 + b % 5, 0.9) for b in range(0, 78, 2)]
    out, _, _ = build_melody(melody_file(notes), tm, q, None, [], beats[-1])
    assert tdm(out) == [(b * 480, 480, 60 + b % 5) for b in range(0, 78, 2)]


def test_empty_and_missing():
    tm, q = setup()
    assert build_melody(None, tm, q, None, [], 30.0)[0] == []
    out, warnings, _ = build_melody(melody_file([]), tm, q, None, [], 60.0)
    assert out == [] and any("Only 0 vocal notes" in w for w in warnings)
