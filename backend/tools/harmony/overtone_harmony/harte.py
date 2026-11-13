"""Harte chord labels (Harte et al., ISMIR 2005): normalisation and parsing to pitch classes.

Output labels look like ``C:maj``, ``A:min7``, ``G:7/3``, ``Bb:sus4(b7)`` or ``N``. Roots are
written with one canonical spelling per pitch class (C C# D Eb E F F# G Ab A Bb B); spelling
for the song's key is the score builder's job (spec §6).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

ROOT_NAMES: tuple[str, ...] = ("C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B")
_LETTER_PC = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}

# Harte shorthands -> interval degrees (Harte 2005, plus the common extensions used by MIREX).
SHORTHANDS: dict[str, tuple[str, ...]] = {
    "maj": ("1", "3", "5"), "min": ("1", "b3", "5"), "dim": ("1", "b3", "b5"), "aug": ("1", "3", "#5"),
    "maj7": ("1", "3", "5", "7"), "min7": ("1", "b3", "5", "b7"), "7": ("1", "3", "5", "b7"),
    "dim7": ("1", "b3", "b5", "bb7"), "hdim7": ("1", "b3", "b5", "b7"), "minmaj7": ("1", "b3", "5", "7"),
    "maj6": ("1", "3", "5", "6"), "min6": ("1", "b3", "5", "6"), "9": ("1", "3", "5", "b7", "9"),
    "maj9": ("1", "3", "5", "7", "9"), "min9": ("1", "b3", "5", "b7", "9"), "sus2": ("1", "2", "5"),
    "sus4": ("1", "4", "5"), "11": ("1", "3", "5", "b7", "9", "11"), "maj11": ("1", "3", "5", "7", "9", "11"),
    "min11": ("1", "b3", "5", "b7", "9", "11"), "13": ("1", "3", "5", "b7", "9", "11", "13"),
    "maj13": ("1", "3", "5", "7", "9", "11", "13"), "min13": ("1", "b3", "5", "b7", "9", "11", "13"),
    "5": ("1", "5"), "1": ("1",),
}
_DEGREE_SEMITONES = {1: 0, 2: 2, 3: 4, 4: 5, 5: 7, 6: 9, 7: 11, 8: 12, 9: 14, 10: 16, 11: 17, 12: 19, 13: 21}
_LABEL_RE = re.compile(r"^([A-G])([#b]*)(?::([^/(]*))?(?:\(([^)]*)\))?(?:/([#b]*\d+))?$")


class HarteError(ValueError):
    pass


def degree_to_semitones(degree: str) -> int:
    m = re.fullmatch(r"([#b]*)(\d+)", degree.strip())
    if not m or int(m.group(2)) not in _DEGREE_SEMITONES:
        raise HarteError(f"bad interval degree {degree!r}")
    shift = m.group(1).count("#") - m.group(1).count("b")
    return (_DEGREE_SEMITONES[int(m.group(2))] + shift) % 12


def note_to_pc(name: str) -> int:
    m = re.fullmatch(r"([A-Ga-g])([#b]*)", name.strip())
    if not m:
        raise HarteError(f"bad note name {name!r}")
    return (_LETTER_PC[m.group(1).upper()] + m.group(2).count("#") - m.group(2).count("b")) % 12


@dataclass(frozen=True)
class ParsedChord:
    root: int  # pitch class 0..11
    intervals: frozenset[int]  # semitones above the root (always includes 0 unless omitted)
    bass: int  # bass pitch class
    shorthand: str  # shorthand as written ("" when only an interval list was given)

    @property
    def pitch_classes(self) -> frozenset[int]:
        return frozenset((self.root + i) % 12 for i in self.intervals)

    @property
    def family(self) -> str:
        """Triad family: maj, min, dim, aug, sus4, sus2, power, or other."""
        iv = self.intervals
        if 4 in iv and 8 in iv and 7 not in iv:
            return "aug"
        if 4 in iv:
            return "maj"
        if 3 in iv and 6 in iv and 7 not in iv:
            return "dim"
        if 3 in iv:
            return "min"
        if 5 in iv and 7 in iv:
            return "sus4"
        if 2 in iv and 7 in iv:
            return "sus2"
        if 7 in iv:
            return "power"
        return "other"


def parse(label: str) -> ParsedChord | None:
    """Parse a Harte label; ``None`` for no-chord ("N") and unknown ("X")."""
    text = label.strip()
    if text in ("N", "X", ""):
        return None
    m = _LABEL_RE.match(text)
    if not m:
        raise HarteError(f"not a Harte chord label: {label!r}")
    letter, accidentals, shorthand, ext, bass = m.groups()
    root = (_LETTER_PC[letter] + accidentals.count("#") - accidentals.count("b")) % 12
    if shorthand is None:  # "C" alone means C:maj; "C(1,3,5)" is an interval list without a shorthand
        shorthand = "" if ext is not None else "maj"
    shorthand = shorthand.strip()
    if shorthand and shorthand not in SHORTHANDS:
        raise HarteError(f"unknown chord shorthand {shorthand!r} in {label!r}")
    intervals = {degree_to_semitones(d) for d in SHORTHANDS.get(shorthand, ())}
    if ext:
        for item in ext.split(","):
            item = item.strip()
            if not item:
                continue
            if item.startswith("*"):
                intervals.discard(degree_to_semitones(item[1:]))
            else:
                intervals.add(degree_to_semitones(item))
    bass_pc = (root + degree_to_semitones(bass)) % 12 if bass else root
    return ParsedChord(root, frozenset(intervals), bass_pc, shorthand)


def normalize(label: str) -> str:
    """Canonical Harte spelling: ``C`` -> ``C:maj``, ``D#:min`` -> ``Eb:min``; ``X`` -> ``N``."""
    text = label.strip()
    if text in ("N", "X", ""):
        return "N"
    m = _LABEL_RE.match(text)
    if not m:
        raise HarteError(f"not a Harte chord label: {label!r}")
    letter, accidentals, shorthand, ext, bass = m.groups()
    root = ROOT_NAMES[(_LETTER_PC[letter] + accidentals.count("#") - accidentals.count("b")) % 12]
    if shorthand is None and ext is None:
        shorthand = "maj"
    out = f"{root}:{shorthand or ''}"
    if ext is not None:
        out += f"({ext})"
    if bass and bass != "1":  # "/1" is root position
        out += f"/{bass}"
    return out


def triad_key(label: str) -> tuple[int, str] | None:
    """(root pitch class, triad family) used to compare chords at triad level; None for N."""
    chord = parse(label)
    return None if chord is None else (chord.root, chord.family)
