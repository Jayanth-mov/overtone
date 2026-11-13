"""Key estimation and chord events (snapping, merging, blips, no-chord, spelling, edits)."""

from __future__ import annotations

import pytest

from overtone.schema import ChordEdit, ChordsFile, KeyCandidate, KeyFile, TimeSignature
from overtone.score.chords import build_chords, parse_chord_spans
from overtone.score.grid import build_grid
from overtone.score.keys import ChordSample, estimate_key
from overtone.score.theory import parse_harte, parse_key, spell_chord
from overtone.score.timemap import TimeMap

from .synth import tool

BEAT = 0.5  # 120 BPM


def grid_4_4(n_beats: int = 64):
    beats = [i * BEAT for i in range(n_beats)]
    g = build_grid(beats, beats[::4], n_beats * BEAT)
    return g, TimeMap(g.bars, 480, TimeSignature())


def chords_of(spans: list[tuple[float, float, str]], key=("C", "major"), edits=None, conf=0.8):
    cf = ChordsFile(tool=tool("harmony"), chords=[{"start": a, "end": b, "label": lb, "confidence": conf}
                                                  for a, b, lb in spans])
    raw, warnings = parse_chord_spans(cf)
    _g, tm = grid_4_4()
    k = parse_key(*key)
    events, w2 = build_chords(raw, tm, k, 1920, edits)
    return events, warnings + w2


def simple(events):
    return [(e.tick, e.dur, e.symbol) for e in events]


# -- key ---------------------------------------------------------------------- #


def kf(tonic, mode, conf, alts=()):
    return KeyFile(tool=tool("harmony"), tonic=tonic, mode=mode, confidence=conf,
                   alternatives=[KeyCandidate(tonic=t, mode=m, score=s) for t, m, s in alts])


def samples(labels: list[str], dur: float = 2.0) -> list[ChordSample]:
    return [ChordSample(parse_harte(lb), dur, i * dur) for i, lb in enumerate(labels)]


def test_key_from_detector_and_evidence_agree():
    res = estimate_key(kf("G", "major", 0.7), samples(["G:maj", "C:maj", "D:maj", "G:maj"] * 4), [], None)
    assert (res.score_key.tonic, res.score_key.mode, res.score_key.fifths) == ("G", "major", 1)
    assert res.score_key.confidence >= 0.7
    assert not res.warnings


def test_key_override_wins():
    res = estimate_key(kf("G", "major", 0.9), samples(["G:maj"] * 4), [], ("Bb", "minor"))
    assert (res.score_key.tonic, res.score_key.mode, res.score_key.fifths, res.score_key.confidence) == \
        ("Bb", "minor", -5, 1.0)
    res = estimate_key(kf("G", "major", 0.9), [], [], ("A#", "minor"))
    assert res.score_key.tonic == "Bb"


def test_unconfident_wrong_detector_is_overruled():
    prog = ["E:maj", "A:maj", "B:7", "E:maj", "C#:min", "A:maj", "B:maj", "E:maj"] * 3
    melody = [(m, 0.5, 0.9) for m in (64, 66, 68, 69, 71, 73, 75, 76) * 6]
    res = estimate_key(kf("F", "major", 0.3), samples(prog), melody, None)
    assert (res.score_key.tonic, res.score_key.mode) == ("E", "major")
    assert any("changed" in w for w in res.warnings)
    # A confident detector is kept, with a disagreement warning.
    res = estimate_key(kf("F", "major", 0.9), samples(prog), melody, None)
    assert res.score_key.tonic == "F"
    assert any("suggest" in w for w in res.warnings)


def test_relative_minor_decided_by_tonic_chord():
    prog = ["A:min", "D:min", "E:7", "A:min", "F:maj", "G:maj", "E:7", "A:min"] * 3
    res = estimate_key(kf("C", "major", 0.5), samples(prog), [], None)
    assert (res.score_key.tonic, res.score_key.mode, res.score_key.fifths) == ("A", "minor", 0)


def test_key_from_evidence_only_and_unknown():
    res = estimate_key(None, samples(["D:maj", "G:maj", "A:7", "D:maj"] * 4), [], None)
    assert (res.score_key.tonic, res.score_key.mode) == ("D", "major")
    res = estimate_key(None, [], [], None)
    assert (res.score_key.tonic, res.score_key.fifths, res.score_key.confidence) == ("C", 0, 0.0)
    assert any("unknown" in w.lower() for w in res.warnings)


def test_key_file_with_bad_tonic():
    res = estimate_key(kf("H", "major", 0.9), samples(["C:maj"] * 4), [], None)
    assert res.score_key.tonic == "C"
    assert any("unknown key" in w for w in res.warnings)


# -- chords ------------------------------------------------------------------- #


def test_chords_snap_to_beats():
    ev, w = chords_of([(0.0, 2.07, "C:maj"), (2.07, 3.96, "A:min7"), (3.96, 6.0, "F:maj"), (6.0, 8.0, "G:7")])
    assert simple(ev) == [(0, 1920, "C"), (1920, 1920, "Am7"), (3840, 1920, "F"), (5760, 1920, "G7")]
    assert not w
    assert ev[1].start_s == pytest.approx(2.0) and ev[1].end_s == pytest.approx(4.0)
    assert ev[1].simple == "Am" and ev[1].quality == "min7" and ev[1].root == "A"


def test_half_beat_only_when_clearly_off_beat():
    # An anticipation on the "and" of beat 4 (3.75 s) is kept; a slightly late change (2.1 s) is not.
    ev, _ = chords_of([(0.0, 2.1, "C:maj"), (2.1, 3.75, "F:maj"), (3.75, 6.0, "G:maj")])
    assert simple(ev) == [(0, 1920, "C"), (1920, 1680, "F"), (3600, 2160, "G")]


def test_merge_repeats_and_drop_blips():
    ev, _ = chords_of([(0.0, 1.0, "C:maj"), (1.0, 2.0, "C:maj"), (2.0, 2.15, "E:min"), (2.15, 4.0, "C:maj"),
                       (4.0, 4.2, "D:min"), (4.2, 6.0, "G:maj"), (6.0, 6.2, "A:min"), (6.2, 8.0, "F:maj")])
    assert simple(ev) == [(0, 3840, "C"), (3840, 1920, "G"), (5760, 1920, "F")]
    # A detection of most of a beat is a real one-beat chord, not a blip.
    ev, _ = chords_of([(0.0, 2.0, "C:maj"), (2.0, 2.4, "A:min"), (2.4, 4.0, "F:maj")])
    assert simple(ev) == [(0, 1920, "C"), (1920, 480, "Am"), (2400, 1440, "F")]


def test_sub_beat_chord_after_snapping_is_absorbed():
    ev, _ = chords_of([(0.0, 1.75, "C:maj"), (1.75, 2.0, "D:min"), (2.0, 4.0, "G:maj")])
    # D:min lasts half a beat after snapping: the previous chord rings on.
    assert simple(ev) == [(0, 1920, "C"), (1920, 1920, "G")]


def test_no_chord_handling():
    spans = [(0.0, 2.0, "N"), (2.0, 4.0, "C:maj"), (4.0, 4.9, "N"), (4.9, 6.0, "C:maj"), (6.0, 8.0, "G:maj"),
             (8.0, 12.0, "N"), (12.0, 14.0, "F:maj"), (14.0, 16.0, "X")]
    ev, _ = chords_of(spans)
    assert simple(ev) == [(1920, 3840, "C"), (5760, 1920, "G"), (7680, 3840, "N.C."), (11520, 1920, "F")]
    nc = ev[2]
    assert (nc.root, nc.quality, nc.simple, nc.bass) == (None, "N", "N.C.", None)


def test_gap_between_detections():
    ev, _ = chords_of([(0.0, 1.8, "C:maj"), (2.0, 4.0, "G:maj"), (8.0, 10.0, "F:maj")])
    assert simple(ev) == [(0, 1920, "C"), (1920, 1920, "G"), (3840, 3840, "N.C."), (7680, 1920, "F")]


def test_spelling_follows_key():
    ev, _ = chords_of([(0, 2, "A#:maj"), (2, 4, "D#:maj"), (4, 6, "G#:min7"), (6, 8, "C#:maj/3")], key=("F", "major"))
    assert [e.symbol for e in ev] == ["Bb", "Eb", "Abm7", "Db/F"]
    ev, _ = chords_of([(0, 2, "Gb:maj"), (2, 4, "Db:7"), (4, 6, "Bb:min")], key=("E", "major"))
    assert [e.symbol for e in ev] == ["F#", "C#7", "A#m"]


def test_bad_labels_warn_and_become_no_chord():
    ev, w = chords_of([(0, 2, "C:maj"), (2, 4, "Q:weird"), (4, 6, "G:maj")])
    assert simple(ev) == [(0, 1920, "C"), (1920, 1920, "N.C."), (3840, 1920, "G")]
    assert any("could not be read" in x for x in w)


def test_confidence_is_duration_weighted():
    cf = ChordsFile(tool=tool("harmony"), chords=[
        {"start": 0.0, "end": 1.0, "label": "C:maj", "confidence": 1.0},
        {"start": 1.0, "end": 2.0, "label": "C:maj", "confidence": 0.5}])
    raw, _ = parse_chord_spans(cf)
    _g, tm = grid_4_4()
    ev, _ = build_chords(raw, tm, parse_key("C", "major"), 1920)
    assert ev[0].confidence == pytest.approx(0.75)


def test_low_confidence_warning():
    _ev, w = chords_of([(0, 4, "C:maj"), (4, 8, "G:maj")], conf=0.2)
    assert any("confidence is low" in x for x in w)


def test_chord_edits():
    spans = [(0, 4, "C:maj"), (4, 8, "G:maj")]
    ev, _ = chords_of(spans, edits=[ChordEdit(tick=3840, symbol="Em7")])
    assert simple(ev) == [(0, 3840, "C"), (3840, 3840, "Em7")]
    assert ev[1].confidence == 1.0
    # an edit inside a chord splits it
    ev, _ = chords_of(spans, edits=[ChordEdit(tick=1920, symbol="F/A")])
    assert simple(ev) == [(0, 1920, "C"), (1920, 1920, "F/A"), (3840, 3840, "G")]
    assert ev[0].end_s == pytest.approx(2.0)
    # N.C. edits, typed sharps respelled for the key, and edits in a gap
    ev, _ = chords_of([(2, 4, "C:maj")], edits=[ChordEdit(tick=960, symbol="A#"), ChordEdit(tick=1920, symbol="N.C.")])
    assert simple(ev) == [(960, 960, "Bb"), (1920, 1920, "N.C.")]
    ev, w = chords_of(spans, edits=[ChordEdit(tick=10 ** 9, symbol="C"), ChordEdit(tick=0, symbol="H7")])
    assert simple(ev) == [(0, 3840, "C"), (3840, 3840, "G")]
    assert len(w) == 2


def test_chord_edits_snap_to_half_beats():
    # A tick from a click position must not make an off-grid chord or a sliver of one.
    spans = [(0, 4, "C:maj"), (4, 8, "G:maj")]
    ev, _ = chords_of(spans, edits=[ChordEdit(tick=1930, symbol="F")])
    assert simple(ev) == [(0, 1920, "C"), (1920, 1920, "F"), (3840, 3840, "G")]
    ev, _ = chords_of(spans, edits=[ChordEdit(tick=3830, symbol="Em")])  # replaces the G at 3840
    assert simple(ev) == [(0, 3840, "C"), (3840, 3840, "Em")]
    ev, _ = chords_of(spans, edits=[ChordEdit(tick=1700, symbol="Dm")])  # nearest half beat: 1680
    assert simple(ev) == [(0, 1680, "C"), (1680, 2160, "Dm"), (3840, 3840, "G")]
    assert all(e.tick % 240 == 0 and e.dur % 240 == 0 for e in ev)


@pytest.mark.parametrize("label,key,symbol", [
    ("F:min", ("G#", "minor"), "Fm"),  # real case (is_it_right): not "E#m" on the raised 6th
    ("C:dim7", ("C#", "minor"), "Cdim7"),
    ("F:dim", ("F#", "major"), "E#dim"),  # E# is the 7th degree of F# major: kept
    ("B:maj", ("Gb", "major"), "Cb"),  # Cb is IV of Gb major: kept
    ("B:maj", ("Db", "major"), "B"),
    ("G#:7/3", ("C#", "minor"), "G#7/B#"),  # a slash bass keeps its interval spelling
    ("C#:maj/3", ("F#", "major"), "C#/E#"),
])
def test_chord_roots_read_naturally(label, key, symbol):
    assert spell_chord(parse_harte(label), parse_key(*key)).symbol == symbol
