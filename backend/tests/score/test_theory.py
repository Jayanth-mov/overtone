"""Note names, keys, Harte parsing, chord naming and key-aware spelling."""

from __future__ import annotations

import pytest

from overtone.score.theory import (NoteName, classify, key_from_pc, midi_to_name, normalize_key, parse_chord,
                                   parse_harte, parse_key, parse_note_name, parse_symbol, quality_from_name,
                                   spell_chord)


def key(tonic: str, mode: str = "major"):
    k = parse_key(tonic, mode)
    assert k is not None
    return k


@pytest.mark.parametrize("text,expected", [
    ("C", NoteName("C", 0)), ("c#", NoteName("C", 1)), ("Bb", NoteName("B", -1)), ("bb", NoteName("B", -1)),
    ("E♭", NoteName("E", -1)), ("F##", NoteName("F", 2)), ("Cb", NoteName("C", -1)), (" G ", NoteName("G", 0)),
])
def test_parse_note_name(text, expected):
    assert parse_note_name(text) == expected


@pytest.mark.parametrize("text", ["", "H", "C#b#", "X", "C###"])
def test_parse_note_name_rejects(text):
    assert parse_note_name(text) is None


@pytest.mark.parametrize("tonic,mode,fifths,name", [
    ("C", "major", 0, "C"), ("G", "major", 1, "G"), ("F", "major", -1, "F"), ("Bb", "major", -2, "Bb"),
    ("F#", "major", 6, "F#"), ("Gb", "major", -6, "Gb"), ("C#", "major", -5, "Db"), ("Cb", "major", 5, "B"),
    ("A", "minor", 0, "A"), ("E", "minor", 1, "E"), ("D", "minor", -1, "D"), ("C", "minor", -3, "C"),
    ("D#", "minor", 6, "D#"), ("Eb", "minor", -6, "Eb"), ("A#", "minor", -5, "Bb"), ("Ab", "minor", 5, "G#"),
    ("D#", "major", -3, "Eb"), ("Fb", "major", 4, "E"),
])
def test_key_fifths_and_normalisation(tonic, mode, fifths, name):
    k = key(tonic, mode)
    assert k.fifths == fifths
    assert str(k.tonic) == name


def test_parse_key_modes():
    assert key("a", "min").mode == "minor"
    assert parse_key("C", "dorian") is None
    assert parse_key("H", "major") is None


@pytest.mark.parametrize("tonic,mode,pc,expected", [
    ("C", "major", 6, "F#"), ("C", "major", 10, "Bb"), ("C", "major", 3, "Eb"), ("C", "major", 8, "Ab"),
    ("C", "major", 1, "Db"), ("F", "major", 10, "Bb"), ("A", "minor", 8, "G#"), ("A", "minor", 6, "F#"),
    ("A", "minor", 1, "C#"), ("E", "major", 7, "G"), ("E", "major", 3, "D#"), ("F#", "major", 5, "E#"),
    ("F#", "major", 0, "C"), ("Gb", "major", 11, "Cb"), ("Gb", "major", 4, "E"), ("Db", "major", 7, "G"),
    ("Db", "major", 6, "Gb"),
    ("C#", "minor", 0, "B#"), ("Eb", "minor", 7, "G"),
])
def test_key_spelling(tonic, mode, pc, expected):
    assert str(key(tonic, mode).spell(pc)) == expected


def test_midi_to_name_octaves():
    assert midi_to_name(60) == (NoteName("C", 0), 4)
    assert midi_to_name(61, key("F")) == (NoteName("D", -1), 4)
    assert midi_to_name(61, key("D")) == (NoteName("C", 1), 4)
    # B#3 and Cb4 keep the octave of their letter.
    assert midi_to_name(60, key("C#", "minor")) == (NoteName("B", 1), 3)
    assert midi_to_name(59, key("Gb")) == (NoteName("C", -1), 4)


@pytest.mark.parametrize("label,symbol,quality,root,bass,simple", [
    ("C:maj", "C", "maj", "C", None, "C"),
    ("C", "C", "maj", "C", None, "C"),
    ("A:min7", "Am7", "min7", "A", None, "Am"),
    ("G:7/3", "G7/B", "7", "G", "B", "G"),
    ("D:7/b7", "D7/C", "7", "D", "C", "D"),
    ("C:maj/5", "C/G", "maj", "C", "G", "C"),
    ("A:min/b3", "Am/C", "min", "A", "C", "Am"),
    ("C:maj(9)", "Cadd9", "add9", "C", None, "C"),
    ("F#:hdim7", "F#m7b5", "hdim7", "F#", None, "F#dim"),
    ("B:dim7", "Bdim7", "dim7", "B", None, "Bdim"),
    ("E:sus4(b7)", "E7sus4", "7sus4", "E", None, "E"),
    ("C:(1,3,5,b7,9)", "C9", "9", "C", None, "C"),
    ("C:min7(*5)", "Cm7", "min7", "C", None, "Cm"),
    ("G:13", "G13", "13", "G", None, "G"),
    ("C:(1,3,5,b7,b9,#9)", "C7(b9,#9)", "7(b9,#9)", "C", None, "C"),
    ("C:maj6", "C6", "6", "C", None, "C"),
    ("A:min6", "Am6", "min6", "A", None, "Am"),
    ("D:sus2", "Dsus2", "sus2", "D", None, "D"),
    ("D:sus4", "Dsus4", "sus4", "D", None, "D"),
    ("E:aug", "Eaug", "aug", "E", None, "Eaug"),
    ("C:minmaj7", "Cm(maj7)", "minmaj7", "C", None, "Cm"),
    ("C:maj7", "Cmaj7", "maj7", "C", None, "C"),
    ("C:9", "C9", "9", "C", None, "C"),
    ("C:min9", "Cm9", "min9", "C", None, "Cm"),
    ("C:maj9", "Cmaj9", "maj9", "C", None, "C"),
    ("E:5", "E5", "5", "E", None, "E"),
    ("C:7(#9)", "C7#9", "7#9", "C", None, "C"),
    ("C:maj6(9)", "C6/9", "69", "C", None, "C"),
    ("C:7/5", "C7/G", "7", "C", "G", "C"),
])
def test_harte_parsing_in_c(label, symbol, quality, root, bass, simple):
    sp = spell_chord(parse_harte(label), key("C"))
    assert (sp.symbol, sp.quality, sp.root, sp.bass, sp.simple) == (symbol, quality, root, bass, simple)


@pytest.mark.parametrize("label", ["N", "X", "n", "N.C.", ""])
def test_no_chord_labels(label):
    assert parse_harte(label) is None
    sp = spell_chord(None, key("C"))
    assert (sp.symbol, sp.root, sp.quality, sp.simple) == ("N.C.", None, "N", "N.C.")


@pytest.mark.parametrize("label,k,symbol", [
    ("A#:maj", ("F", "major"), "Bb"),
    ("Gb:min", ("E", "major"), "F#m"),
    ("D:7/3", ("G", "major"), "D7/F#"),
    ("Db:maj7", ("Ab", "major"), "Dbmaj7"),
    ("C#:maj7", ("Ab", "major"), "Dbmaj7"),
    ("Bb:maj", ("C", "major"), "Bb"),
    ("A#:maj", ("C", "major"), "Bb"),
    ("Eb:maj", ("C", "minor"), "Eb"),
    ("E:7", ("A", "minor"), "E7"),
    ("G#:dim7", ("A", "minor"), "G#dim7"),
    ("Ab:dim7", ("A", "minor"), "G#dim7"),
    ("E:maj/3", ("A", "minor"), "E/G#"),
    ("B:maj/3", ("E", "major"), "B/D#"),
    ("F:maj/3", ("Bb", "major"), "F/A"),
    ("Gb:maj", ("Db", "major"), "Gb"),
    ("F#:maj", ("Db", "major"), "Gb"),
])
def test_key_aware_spelling(label, k, symbol):
    assert spell_chord(parse_harte(label), key(*k)).symbol == symbol


@pytest.mark.parametrize("text,symbol,quality", [
    ("Am7", "Am7", "min7"), ("G/B", "G/B", "maj"), ("F#m7b5", "F#m7b5", "hdim7"), ("Bbmaj7", "Bbmaj7", "maj7"),
    ("Csus4", "Csus4", "sus4"), ("Csus", "Csus4", "sus4"), ("C7sus4", "C7sus4", "7sus4"), ("Cadd9", "Cadd9", "add9"),
    ("C6/9", "C6/9", "69"), ("Ebm", "Ebm", "min"), ("C+", "Caug", "aug"), ("C°7", "Cdim7", "dim7"),
    ("Cø7", "Cm7b5", "hdim7"), ("Cm(maj7)", "Cm(maj7)", "minmaj7"), ("CM7", "Cmaj7", "maj7"),
    ("C-7", "Cm7", "min7"), ("D/F#", "D/F#", "maj"), ("Am/G", "Am/G", "min"), ("C7(b9)", "C7b9", "7b9"),
])
def test_display_symbols(text, symbol, quality):
    sp = spell_chord(parse_symbol(text), key("C"))
    assert (sp.symbol, sp.quality) == (symbol, quality)


def test_unknown_suffix_is_kept():
    sp = spell_chord(parse_symbol("Cfoo7"), key("C"))
    assert sp.symbol == "Cfoo7"
    assert sp.quality == "other"
    assert sp.simple == "C"
    sp = spell_chord(parse_symbol("Cmi9no5"), key("C"))
    assert sp.simple == "Cm"


def test_parse_chord_accepts_both_forms():
    assert parse_chord("A:min7").quality.name == "min7"
    assert parse_chord("Am7").quality.name == "min7"
    assert parse_chord("N.C.") is None
    with pytest.raises(ValueError):
        parse_chord("H7")


def test_classify_and_quality_roundtrip():
    q = classify(frozenset({0, 4, 7, 10, 1, 3}))
    assert q.name == "7(b9,#9)"
    assert q.family == "maj"
    again = quality_from_name(q.name)
    assert again is not None and again.pcs == q.pcs
    assert classify(frozenset({0, 4, 10})).name == "7"  # omitted fifth
    assert classify(frozenset({0})).name == "5"
    for name in ("maj", "min7", "hdim7", "7sus4", "add9", "13"):
        assert quality_from_name(name) is not None
    assert quality_from_name("nonsense") is None


def test_musicxml_kinds():
    assert quality_from_name("7sus4").mxl_kind == "suspended-fourth"
    assert quality_from_name("7sus4").mxl_degrees == ((7, -1, "add"),)
    assert quality_from_name("hdim7").mxl_kind == "half-diminished"
    assert quality_from_name("min7").mxl_kind == "minor-seventh"


def test_key_from_pc_defaults():
    assert str(key_from_pc(6, "major").tonic) == "F#"
    assert str(key_from_pc(3, "minor").tonic) == "Eb"
    assert str(key_from_pc(10, "minor").tonic) == "Bb"
    assert normalize_key(NoteName("C", 1), "major").fifths == -5
