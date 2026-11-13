from __future__ import annotations

from pathlib import Path

import pytest

from overtone_harmony import THIRD_PARTY_DIR, ensure_third_party_on_path, harte


@pytest.mark.parametrize("raw, expected", [
    ("C", "C:maj"),
    ("C:maj", "C:maj"),
    ("D#:min", "Eb:min"),
    ("A#:maj7", "Bb:maj7"),
    ("Db:7", "C#:7"),
    ("G:7/3", "G:7/3"),
    ("C:sus4(b7)", "C:sus4(b7)"),
    ("C:maj/1", "C:maj"),
    ("Cb:min", "B:min"),
    ("N", "N"),
    ("X", "N"),
])
def test_normalize(raw, expected):
    assert harte.normalize(raw) == expected


def test_parse_inversion_and_family():
    g7 = harte.parse("G:7/3")
    assert g7.root == 7
    assert g7.intervals == frozenset({0, 4, 7, 10})
    assert g7.bass == 11  # B
    assert g7.family == "maj"
    assert harte.parse("A:hdim7").family == "dim"
    assert harte.parse("F#:dim7").family == "dim"
    assert harte.parse("C:sus4(b7)").family == "sus4"
    assert harte.parse("C:sus2").family == "sus2"
    assert harte.parse("E:aug").family == "aug"
    assert harte.parse("D:5").family == "power"
    assert harte.parse("Bb:min7").pitch_classes == frozenset({10, 1, 5, 8})
    assert harte.parse("C:(1,b3,5)").family == "min"
    assert harte.parse("C:maj(*5)").intervals == frozenset({0, 4})
    assert harte.parse("N") is None
    assert harte.triad_key("A:min7") == (9, "min")


@pytest.mark.parametrize("bad", ["H:maj", "C:foo", "C:maj/x", "Cmaj7"])
def test_parse_rejects_garbage(bad):
    with pytest.raises(harte.HarteError):
        harte.parse(bad)


def _model_vocabularies() -> list[str]:
    ensure_third_party_on_path()
    from btc_ismir19.vocab import idx2voca_chord
    from ismir2019_chord.xhmm_ismir import XHMMDecoder

    labels = [lab for lab in idx2voca_chord().values()]
    for vocab in ("submission", "extended", "ismir2017"):
        decoder = XHMMDecoder(template_file=str(Path(THIRD_PARTY_DIR) / "ismir2019_chord" / "data" / f"{vocab}_chord_list.txt"))
        labels += [name for _, name in decoder.known_chord_array]
    return labels


def test_every_model_label_normalises_parses_and_is_valid_harte():
    labels = _model_vocabularies()
    assert len(labels) > 400
    mir_eval = pytest.importorskip("mir_eval")
    for raw in labels:
        norm = harte.normalize(raw)
        parsed = harte.parse(norm)
        if norm == "N":
            assert parsed is None
            continue
        assert parsed is not None
        assert 0 in parsed.intervals
        mir_eval.chord.validate_chord_label(norm)
        # The normalised label means the same chord as the raw one.
        a = mir_eval.chord.encode(raw)
        b = mir_eval.chord.encode(norm)
        assert a[0] == b[0] and list(a[1]) == list(b[1]) and a[2] == b[2], raw
