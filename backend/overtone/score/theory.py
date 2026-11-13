"""Music theory for the score builder and exporters.

Pure, deterministic helpers:

* note names: parsing ("C#", "Bb", "e♭") and spelling a pitch class for a key;
* keys: circle-of-fifths position (``fifths``) and enharmonic normalisation
  (no key signature beyond 6 accidentals unless the input insists on 6);
* chords: Harte labels ("A:min7", "G:7/3", "C:maj(9)", "N") and display symbols
  ("Am7", "G/B", "N.C.") are both parsed into a :class:`ChordSpec`; a spec is
  classified into a canonical quality ("min7", "hdim7", "7sus4" ...) and spelled
  for a key into a :class:`SpelledChord` (symbol, root, bass, simple form).

Pitch classes are integers 0..11 with C = 0.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import cast

from ..schema import Mode

LETTERS = "CDEFGAB"
NATURAL_PC = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
# Circle-of-fifths position of each natural letter (C = 0, G = 1, F = -1 ...).
_LETTER_FIFTHS = {"F": -1, "C": 0, "G": 1, "D": 2, "A": 3, "E": 4, "B": 5}


def wrap_semitones(x: int) -> int:
    """Map an interval in semitones to the range -6..5."""
    return ((x + 6) % 12) - 6


# --------------------------------------------------------------------------- #
# Note names
# --------------------------------------------------------------------------- #


@dataclass(frozen=True, slots=True)
class NoteName:
    """A spelled pitch class: letter plus alteration (-2..2)."""

    letter: str
    alter: int = 0

    @property
    def pc(self) -> int:
        return (NATURAL_PC[self.letter] + self.alter) % 12

    @property
    def fifths(self) -> int:
        """Circle-of-fifths position (C = 0, F# = 6, Bb = -2)."""
        return _LETTER_FIFTHS[self.letter] + 7 * self.alter

    def __str__(self) -> str:
        return self.letter + ("#" * self.alter if self.alter > 0 else "b" * (-self.alter))

    def shifted(self, letter_steps: int, semitones: int) -> NoteName:
        """The note ``letter_steps`` letters and ``semitones`` semitones above this one."""
        letter = LETTERS[(LETTERS.index(self.letter) + letter_steps) % 7]
        alter = wrap_semitones(self.pc + semitones - NATURAL_PC[letter])
        return NoteName(letter, alter)


_SHARP_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
_FLAT_NAMES = ("C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B")
_ODD_NAMES = {NoteName("B", 1), NoteName("E", 1), NoteName("C", -1), NoteName("F", -1)}


def parse_note_name(text: str) -> NoteName | None:
    """Parse "C", "c#", "Bb", "B♭", "F##", "Ebb"; None when it is not a note name."""
    s = text.strip()
    if not s:
        return None
    letter = s[0].upper()
    if letter not in NATURAL_PC:
        return None
    steps = []
    for ch in s[1:]:
        if ch in ("#", "♯"):
            steps.append(1)
        elif ch in ("b", "♭"):
            steps.append(-1)
        elif ch == "𝄪":
            steps.append(2)
        elif ch == "𝄫":
            steps.append(-2)
        else:
            return None
    if steps and not (all(x > 0 for x in steps) or all(x < 0 for x in steps)):
        return None  # mixed sharps and flats
    alter = sum(steps)
    if abs(alter) > 2:
        return None
    return NoteName(letter, alter)


def plain_name(pc: int, prefer_flats: bool) -> NoteName:
    """Simplest spelling of a pitch class: naturals, else one sharp or one flat."""
    name = (_FLAT_NAMES if prefer_flats else _SHARP_NAMES)[pc % 12]
    parsed = parse_note_name(name)
    assert parsed is not None
    return parsed


def midi_to_name(midi: int, key: Key | None = None) -> tuple[NoteName, int]:
    """Spell a MIDI note for ``key``; returns (name, octave) with C4 = 60."""
    name = key.spell(midi % 12) if key else plain_name(midi % 12, prefer_flats=False)
    # The octave follows the letter: B#3 is MIDI 60, Cb4 is MIDI 59.
    octave = (midi - name.alter - NATURAL_PC[name.letter]) // 12 - 1
    return name, octave


# --------------------------------------------------------------------------- #
# Keys
# --------------------------------------------------------------------------- #

# Scale degree (0..6) used to spell each chromatic offset above the tonic. Chosen
# so common chromatic chords read naturally: bII, bIII, #IV, bVI, bVII in major;
# the raised 6th/7th and the Picardy third in minor.
_DEGREE_OF_OFFSET = (0, 1, 1, 2, 2, 3, 3, 4, 5, 5, 6, 6)
_MAJOR_STEPS = (0, 2, 4, 5, 7, 9, 11)
_MINOR_STEPS = (0, 2, 3, 5, 7, 8, 10)

# Default spelling of a key given only its tonic pitch class.
_DEFAULT_MAJOR = ("C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B")
_DEFAULT_MINOR = ("C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B")


@dataclass(frozen=True)
class Key:
    tonic: NoteName
    mode: Mode

    @property
    def fifths(self) -> int:
        return self.tonic.fifths - (3 if self.mode == "minor" else 0)

    @property
    def tonic_pc(self) -> int:
        return self.tonic.pc

    @property
    def name(self) -> str:
        return f"{self.tonic} {self.mode}"

    @property
    def short_name(self) -> str:
        """"C", "Am", "F#m" (ChordPro / MIDI style)."""
        return f"{self.tonic}{'m' if self.mode == 'minor' else ''}"

    def scale(self) -> tuple[NoteName, ...]:
        steps = _MINOR_STEPS if self.mode == "minor" else _MAJOR_STEPS
        return tuple(self.tonic.shifted(i, steps[i]) for i in range(7))

    def _diatonic_names(self) -> frozenset[NoteName]:
        names = set(self.scale())
        if self.mode == "minor":  # melodic/harmonic minor: raised 6th and 7th
            names.add(self.tonic.shifted(5, 9))
            names.add(self.tonic.shifted(6, 11))
        return frozenset(names)

    def spell(self, pc: int) -> NoteName:
        """Spell pitch class ``pc`` to fit this key (F# vs Gb, Bb vs A#)."""
        offset = (pc - self.tonic.pc) % 12
        name = self.tonic.shifted(_DEGREE_OF_OFFSET[offset], offset)
        if abs(name.alter) >= 2 or (name in _ODD_NAMES and name not in self._diatonic_names()):
            # Chromatic note that would need a double accidental, B#, E#, Cb or Fb:
            # use the plain enharmonic in the key signature's direction.
            name = plain_name(pc, prefer_flats=self.fifths < 0)
        return name

    def contains_pc(self, pc: int) -> bool:
        return any(n.pc == pc % 12 for n in self.scale())


def normalize_key(tonic: NoteName, mode: str) -> Key:
    """Respell a key so its signature is valid: at most 7 accidentals, and 7 only
    when no 5-accidental enharmonic exists (C# major -> Db major, A# minor -> Bb minor)."""
    m = cast(Mode, "minor" if mode == "minor" else "major")
    key = Key(tonic, m)
    if abs(key.fifths) < 7:
        return key
    best = key
    for alter in (-1, 0, 1):
        for letter in LETTERS:
            cand = NoteName(letter, alter)
            if cand.pc == tonic.pc:
                k = Key(cand, m)
                if abs(k.fifths) < abs(best.fifths):
                    best = k
    return best


def key_from_pc(pc: int, mode: str) -> Key:
    names = _DEFAULT_MINOR if mode == "minor" else _DEFAULT_MAJOR
    tonic = parse_note_name(names[pc % 12])
    assert tonic is not None
    return Key(tonic, "minor" if mode == "minor" else "major")


def parse_key(tonic: str, mode: str) -> Key | None:
    """Parse a tonic string ("F#", "Bb", "a") + mode into a normalised key."""
    name = parse_note_name(tonic)
    if name is None:
        return None
    m = mode.strip().lower()
    if m in ("maj", "major", "ionian"):
        m = "major"
    elif m in ("min", "minor", "aeolian"):
        m = "minor"
    else:
        return None
    return normalize_key(name, m)


# --------------------------------------------------------------------------- #
# Chord qualities
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class Quality:
    name: str  # canonical name (ChordEvent.quality)
    pcs: frozenset[int]  # pitch classes relative to the root
    suffix: str  # display suffix after the root ("m7", "maj7", "")
    family: str  # triad family for the simple form: maj | min | dim | aug
    mxl_kind: str  # MusicXML <kind> value
    mxl_degrees: tuple[tuple[int, int, str], ...] = ()  # (value, alter, add|alter|subtract)


def _q(name: str, pcs: tuple[int, ...], suffix: str, family: str, kind: str,
       degrees: tuple[tuple[int, int, str], ...] = ()) -> Quality:
    return Quality(name, frozenset(pcs), suffix, family, kind, degrees)


# Ordered: on equal pitch-class sets the first entry wins.
QUALITIES: tuple[Quality, ...] = (
    _q("maj", (0, 4, 7), "", "maj", "major"),
    _q("min", (0, 3, 7), "m", "min", "minor"),
    _q("dim", (0, 3, 6), "dim", "dim", "diminished"),
    _q("aug", (0, 4, 8), "aug", "aug", "augmented"),
    _q("sus2", (0, 2, 7), "sus2", "maj", "suspended-second"),
    _q("sus4", (0, 5, 7), "sus4", "maj", "suspended-fourth"),
    _q("5", (0, 7), "5", "maj", "power"),
    _q("6", (0, 4, 7, 9), "6", "maj", "major-sixth"),
    _q("min6", (0, 3, 7, 9), "m6", "min", "minor-sixth"),
    _q("7", (0, 4, 7, 10), "7", "maj", "dominant"),
    _q("maj7", (0, 4, 7, 11), "maj7", "maj", "major-seventh"),
    _q("min7", (0, 3, 7, 10), "m7", "min", "minor-seventh"),
    _q("minmaj7", (0, 3, 7, 11), "m(maj7)", "min", "major-minor"),
    _q("dim7", (0, 3, 6, 9), "dim7", "dim", "diminished-seventh"),
    _q("hdim7", (0, 3, 6, 10), "m7b5", "dim", "half-diminished"),
    _q("aug7", (0, 4, 8, 10), "7#5", "aug", "augmented-seventh"),
    _q("augmaj7", (0, 4, 8, 11), "maj7#5", "aug", "major-seventh", ((5, 1, "alter"),)),
    _q("7sus4", (0, 5, 7, 10), "7sus4", "maj", "suspended-fourth", ((7, -1, "add"),)),
    _q("7sus2", (0, 2, 7, 10), "7sus2", "maj", "suspended-second", ((7, -1, "add"),)),
    _q("add9", (0, 2, 4, 7), "add9", "maj", "major", ((9, 0, "add"),)),
    _q("madd9", (0, 2, 3, 7), "m(add9)", "min", "minor", ((9, 0, "add"),)),
    _q("69", (0, 2, 4, 7, 9), "6/9", "maj", "major-sixth", ((9, 0, "add"),)),
    _q("min69", (0, 2, 3, 7, 9), "m6/9", "min", "minor-sixth", ((9, 0, "add"),)),
    _q("9", (0, 2, 4, 7, 10), "9", "maj", "dominant-ninth"),
    _q("maj9", (0, 2, 4, 7, 11), "maj9", "maj", "major-ninth"),
    _q("min9", (0, 2, 3, 7, 10), "m9", "min", "minor-ninth"),
    _q("9sus4", (0, 2, 5, 7, 10), "9sus4", "maj", "suspended-fourth", ((7, -1, "add"), (9, 0, "add"))),
    _q("11", (0, 2, 4, 5, 7, 10), "11", "maj", "dominant-11th"),
    _q("maj11", (0, 2, 4, 5, 7, 11), "maj11", "maj", "major-11th"),
    _q("min11", (0, 2, 3, 5, 7, 10), "m11", "min", "minor-11th"),
    _q("13", (0, 2, 4, 7, 9, 10), "13", "maj", "dominant-13th"),
    _q("13", (0, 2, 4, 5, 7, 9, 10), "13", "maj", "dominant-13th"),
    _q("maj13", (0, 2, 4, 7, 9, 11), "maj13", "maj", "major-13th"),
    _q("maj13", (0, 2, 4, 5, 7, 9, 11), "maj13", "maj", "major-13th"),
    _q("min13", (0, 2, 3, 7, 9, 10), "m13", "min", "minor-13th"),
    _q("min13", (0, 2, 3, 5, 7, 9, 10), "m13", "min", "minor-13th"),
    _q("7b9", (0, 1, 4, 7, 10), "7b9", "maj", "dominant", ((9, -1, "add"),)),
    _q("7#9", (0, 3, 4, 7, 10), "7#9", "maj", "dominant", ((9, 1, "add"),)),
    _q("7b5", (0, 4, 6, 10), "7b5", "maj", "dominant", ((5, -1, "alter"),)),
    _q("7#11", (0, 4, 6, 7, 10), "7#11", "maj", "dominant", ((11, 1, "add"),)),
    _q("maj7#11", (0, 4, 6, 7, 11), "maj7#11", "maj", "major-seventh", ((11, 1, "add"),)),
)
QUALITY_BY_NAME: dict[str, Quality] = {}
for _qual in QUALITIES:
    QUALITY_BY_NAME.setdefault(_qual.name, _qual)
_QUALITY_BY_PCS: dict[frozenset[int], Quality] = {}
for _qual in QUALITIES:
    _QUALITY_BY_PCS.setdefault(_qual.pcs, _qual)

# Bases considered when a set has no exact match (triads, sixths and sevenths).
_BASES = [q for q in QUALITIES if len(q.pcs) <= 4 and q.name not in ("add9", "madd9")]
# Names for tones left over after matching a base quality (semitones above the root).
_TENSION_NAMES = {1: "b9", 2: "9", 3: "#9", 5: "11", 6: "#11", 8: "b13", 9: "13", 10: "b7", 11: "maj7",
                  4: "3", 7: "5"}
_TENSION_DEGREES = {"b9": (9, -1), "9": (9, 0), "#9": (9, 1), "11": (11, 0), "#11": (11, 1),
                    "b13": (13, -1), "13": (13, 0), "b7": (7, -1), "maj7": (7, 0), "3": (3, 0), "5": (5, 0)}

SIMPLE_SUFFIX = {"maj": "", "min": "m", "dim": "dim", "aug": "aug"}
NO_CHORD = "N.C."


def classify(pcs: frozenset[int]) -> Quality:
    """Name a set of pitch classes (relative to the root, root included).

    Exact matches come from :data:`QUALITIES`. Otherwise the richest base chord
    contained in the set (an omitted 5th is tolerated) is extended with tension
    names: {0,1,3,4,7,10} -> "7(b9,#9)".
    """
    pcs = frozenset(p % 12 for p in pcs) | {0}
    exact = _QUALITY_BY_PCS.get(pcs)
    if exact:
        return exact
    no5 = 7 not in pcs
    best: Quality | None = None
    best_score = -1
    for q in _BASES:
        need = q.pcs - {7} if no5 else q.pcs
        if need <= pcs:
            leftovers = pcs - q.pcs
            # A leftover 3rd or 5th means the base is the wrong chord family.
            score = len(q.pcs & pcs) * 10 + len(q.pcs) - 15 * len(leftovers & {4, 7})
            if score > best_score:
                best, best_score = q, score
    if best is None:  # nothing fits (e.g. {0, 1, 2}): fall back on the third
        best = QUALITY_BY_NAME["min" if 3 in pcs and 4 not in pcs else "maj"]
    extras = sorted(pcs - best.pcs - {0}, key=lambda p: (_TENSION_DEGREES[_TENSION_NAMES[p]][0], p))
    if not extras:
        return best
    names = [_TENSION_NAMES[p] for p in extras]
    degrees = best.mxl_degrees + tuple(
        (_TENSION_DEGREES[n][0], _TENSION_DEGREES[n][1], "add") for n in names)
    return Quality(f"{best.name}({','.join(names)})", pcs, f"{best.suffix}({','.join(names)})",
                   best.family, best.mxl_kind, degrees)


def quality_from_name(name: str) -> Quality | None:
    """Inverse of :func:`classify` for a ChordEvent.quality string."""
    if name in QUALITY_BY_NAME:
        return QUALITY_BY_NAME[name]
    m = re.fullmatch(r"([^()]+)\(([^()]+)\)", name)
    if not m or m.group(1) not in QUALITY_BY_NAME:
        return None
    base = QUALITY_BY_NAME[m.group(1)]
    pcs = set(base.pcs)
    inverse = {v: k for k, v in _TENSION_NAMES.items()}
    for part in m.group(2).split(","):
        if part not in inverse:
            return None
        pcs.add(inverse[part])
    return classify(frozenset(pcs))


# --------------------------------------------------------------------------- #
# Chord labels
# --------------------------------------------------------------------------- #

_DEGREE_SEMITONES = {1: 0, 2: 2, 3: 4, 4: 5, 5: 7, 6: 9, 7: 11, 8: 12, 9: 14, 10: 16, 11: 17, 12: 19, 13: 21}

_HARTE_SHORTHANDS: dict[str, tuple[str, ...]] = {
    "maj": ("1", "3", "5"), "min": ("1", "b3", "5"), "dim": ("1", "b3", "b5"), "aug": ("1", "3", "#5"),
    "maj7": ("1", "3", "5", "7"), "min7": ("1", "b3", "5", "b7"), "7": ("1", "3", "5", "b7"),
    "dim7": ("1", "b3", "b5", "bb7"), "hdim7": ("1", "b3", "b5", "b7"), "minmaj7": ("1", "b3", "5", "7"),
    "maj6": ("1", "3", "5", "6"), "min6": ("1", "b3", "5", "6"), "9": ("1", "3", "5", "b7", "9"),
    "maj9": ("1", "3", "5", "7", "9"), "min9": ("1", "b3", "5", "b7", "9"), "sus2": ("1", "2", "5"),
    "sus4": ("1", "4", "5"), "11": ("1", "3", "5", "b7", "9", "11"), "maj11": ("1", "3", "5", "7", "9", "11"),
    "min11": ("1", "b3", "5", "b7", "9", "11"), "13": ("1", "3", "5", "b7", "9", "11", "13"),
    "maj13": ("1", "3", "5", "7", "9", "11", "13"), "min13": ("1", "b3", "5", "b7", "9", "11", "13"),
    # Common non-standard shorthands seen in chord-recognition outputs.
    "5": ("1", "5"), "1": ("1",), "6": ("1", "3", "5", "6"), "hdim": ("1", "b3", "b5", "b7"),
    "aug7": ("1", "3", "#5", "b7"), "7sus4": ("1", "4", "5", "b7"), "sus4(b7)": ("1", "4", "5", "b7"),
    "add9": ("1", "3", "5", "9"), "minmaj": ("1", "b3", "5", "7"), "sus": ("1", "4", "5"),
    "maj(9)": ("1", "3", "5", "9"), "min(9)": ("1", "b3", "5", "9"),
}

# Display suffix -> canonical quality name (for typed chord edits and plain labels).
_SUFFIX_ALIASES: dict[str, str] = {
    "": "maj", "M": "maj", "maj": "maj", "major": "maj", "Δ": "maj7",
    "m": "min", "min": "min", "-": "min", "minor": "min", "mi": "min",
    "dim": "dim", "°": "dim", "o": "dim", "aug": "aug", "+": "aug", "#5": "aug",
    "sus2": "sus2", "2": "sus2", "sus4": "sus4", "sus": "sus4", "4": "sus4", "5": "5", "(no3)": "5",
    "6": "6", "maj6": "6", "M6": "6", "add6": "6", "m6": "min6", "min6": "min6", "-6": "min6",
    "7": "7", "dom7": "7", "maj7": "maj7", "M7": "maj7", "ma7": "maj7", "Maj7": "maj7", "Δ7": "maj7",
    "j7": "maj7", "m7": "min7", "min7": "min7", "-7": "min7", "mi7": "min7",
    "m(maj7)": "minmaj7", "mmaj7": "minmaj7", "mMaj7": "minmaj7", "mM7": "minmaj7", "m/maj7": "minmaj7",
    "minmaj7": "minmaj7", "-maj7": "minmaj7", "-(maj7)": "minmaj7",
    "dim7": "dim7", "°7": "dim7", "o7": "dim7", "m7b5": "hdim7", "m7(b5)": "hdim7", "ø": "hdim7",
    "ø7": "hdim7", "min7b5": "hdim7", "-7b5": "hdim7", "hdim7": "hdim7", "hdim": "hdim7",
    "7#5": "aug7", "7(#5)": "aug7", "aug7": "aug7", "+7": "aug7", "7+": "aug7",
    "maj7#5": "augmaj7", "maj7(#5)": "augmaj7", "+maj7": "augmaj7",
    "7sus4": "7sus4", "7sus": "7sus4", "sus7": "7sus4", "7sus2": "7sus2",
    "add9": "add9", "add2": "add9", "(add9)": "add9", "m(add9)": "madd9", "madd9": "madd9", "madd2": "madd9",
    "6/9": "69", "69": "69", "6(9)": "69", "m6/9": "min69", "m69": "min69",
    "9": "9", "maj9": "maj9", "M9": "maj9", "m9": "min9", "min9": "min9", "-9": "min9",
    "9sus4": "9sus4", "9sus": "9sus4", "11": "11", "maj11": "maj11", "m11": "min11", "min11": "min11",
    "13": "13", "maj13": "maj13", "M13": "maj13", "m13": "min13", "min13": "min13",
    "7b9": "7b9", "7(b9)": "7b9", "7#9": "7#9", "7(#9)": "7#9", "7b5": "7b5", "7(b5)": "7b5",
    "7#11": "7#11", "7(#11)": "7#11", "maj7#11": "maj7#11", "maj7(#11)": "maj7#11",
}


@dataclass(frozen=True)
class ChordSpec:
    """A parsed chord, independent of key and spelling."""

    root: NoteName
    quality: Quality
    bass_semitones: int | None = None  # bass above the root (0..11); None = root position
    bass_letter_steps: int | None = None  # letter distance root -> bass when known (Harte degrees)
    bass_name: NoteName | None = None  # absolute bass spelling when the label gave one
    raw_suffix: str | None = None  # unrecognised display suffix, kept verbatim

    @property
    def root_pc(self) -> int:
        return self.root.pc

    @property
    def bass_pc(self) -> int | None:
        if self.bass_semitones is None:
            return None
        return (self.root.pc + self.bass_semitones) % 12

    def same_chord(self, other: ChordSpec | None) -> bool:
        return (other is not None and self.root_pc == other.root_pc and self.quality.pcs == other.quality.pcs
                and self.quality.name == other.quality.name and self.bass_pc == other.bass_pc
                and self.raw_suffix == other.raw_suffix)


class ChordParseError(ValueError):
    pass


_NO_CHORD_LABELS = {"n", "x", "nc", "n.c.", "n.c", "none", "-", "", "no chord"}
_DEGREE_RE = re.compile(r"^(\*)?([#b♯♭]*)(\d{1,2})$")


def _parse_degree(text: str) -> tuple[bool, int, int]:
    """Harte degree "b7" / "#11" / "*5" -> (omit, semitones above root, letter steps)."""
    m = _DEGREE_RE.match(text.strip())
    if not m:
        raise ChordParseError(f"bad interval {text!r}")
    number = int(m.group(3))
    if number not in _DEGREE_SEMITONES:
        raise ChordParseError(f"bad interval {text!r}")
    semis = _DEGREE_SEMITONES[number]
    for ch in m.group(2):
        semis += 1 if ch in "#♯" else -1
    return bool(m.group(1)), semis, (number - 1) % 7


def _harte_quality(qual: str) -> frozenset[int]:
    qual = qual.strip()
    if qual in _HARTE_SHORTHANDS:
        degrees = list(_HARTE_SHORTHANDS[qual])
        extra = ""
    else:
        m = re.fullmatch(r"([^()]*)(?:\(([^()]*)\))?", qual)
        if not m:
            raise ChordParseError(f"bad quality {qual!r}")
        short, extra = m.group(1).strip(), m.group(2) or ""
        if short and short not in _HARTE_SHORTHANDS:
            raise ChordParseError(f"unknown shorthand {short!r}")
        if not short and not extra.strip():
            raise ChordParseError("empty quality")
        degrees = list(_HARTE_SHORTHANDS[short]) if short else ["1"]
    pcs = set()
    for d in degrees:
        _, semis, _ = _parse_degree(d)
        pcs.add(semis % 12)
    for d in (p for p in extra.split(",") if p.strip()):
        omit, semis, _ = _parse_degree(d)
        if omit:
            pcs.discard(semis % 12)
        else:
            pcs.add(semis % 12)
    pcs.add(0)
    return frozenset(pcs)


def _parse_bass(root: NoteName, bass: str) -> tuple[int, int | None, NoteName | None]:
    bass = bass.strip()
    note = parse_note_name(bass)
    if note is not None:
        return (note.pc - root.pc) % 12, None, note
    omit, semis, steps = _parse_degree(bass)
    if omit:
        raise ChordParseError(f"bad bass {bass!r}")
    return semis % 12, steps, None


_ROOT_RE = re.compile(r"^([A-Ga-g](?:[#♯]{1,2}|[b♭]{1,2})?)(.*)$")


def parse_harte(label: str) -> ChordSpec | None:
    """Parse a Harte chord label; None for "N"/"X" (no chord).

    Accepts the full Harte grammar ("C:maj7", "D:min(9)", "G:7/3", "E:(1,b3,5)")
    plus the plain display forms some tools emit ("Am7", "C#m", "G/B").
    Raises :class:`ChordParseError` when the label cannot be understood.
    """
    text = label.strip()
    if text.lower() in _NO_CHORD_LABELS:
        return None
    m = _ROOT_RE.match(text)
    if not m:
        raise ChordParseError(f"bad chord label {label!r}")
    root_text, rest = m.group(1), m.group(2)
    # Lower-case "b" right after the root letter is a flat ("Bb"), never "b" the note.
    root = parse_note_name(root_text[0].upper() + root_text[1:])
    if root is None:
        raise ChordParseError(f"bad root in {label!r}")
    if rest.startswith(":") or rest == "" or (rest.startswith("/") and _DEGREE_RE.match(rest[1:].strip())):
        qual_text, _, bass_text = rest[1:].partition("/") if rest.startswith(":") else ("", "", rest[1:])
        pcs = _harte_quality(qual_text) if qual_text.strip() else _HARTE_PCS_MAJ
        quality = classify(pcs)
        if bass_text.strip():
            semis, steps, bass_name = _parse_bass(root, bass_text)
            return _with_bass(root, quality, semis, steps, bass_name)
        return ChordSpec(root, quality)
    return parse_symbol(text)


_HARTE_PCS_MAJ = frozenset({0, 4, 7})
_SYMBOL_RE = re.compile(r"^\s*([A-G](?:[#♯]|[b♭])?)(.*?)(?:/\s*([A-G](?:[#♯]|[b♭])?))?\s*$")


def parse_symbol(symbol: str) -> ChordSpec | None:
    """Parse a display chord symbol ("Am7", "F#m7b5", "G/B", "Bbmaj7", "N.C.").

    Unknown suffixes are kept verbatim (``raw_suffix``) on a chord with the
    closest plain triad as its quality, so a user's typed chord is never lost.
    """
    text = symbol.strip()
    if text.lower() in _NO_CHORD_LABELS:
        return None
    m = _SYMBOL_RE.match(text)
    if not m:
        raise ChordParseError(f"bad chord symbol {symbol!r}")
    root = parse_note_name(m.group(1))
    if root is None:
        raise ChordParseError(f"bad root in {symbol!r}")
    suffix = m.group(2).strip()
    raw_suffix = None
    name = _SUFFIX_ALIASES.get(suffix) or _SUFFIX_ALIASES.get(suffix.replace(" ", ""))
    if name is None:
        squashed = suffix.replace(" ", "").replace("(", "").replace(")", "")
        name = _SUFFIX_ALIASES.get(squashed)
    if name is not None:
        quality = QUALITY_BY_NAME[name]
    else:
        try:  # maybe a Harte quality without the colon ("Cmin7" is caught above; "C(1,3,5)")
            quality = classify(_harte_quality(suffix))
        except ChordParseError:
            lowered = suffix.lower()
            minor = lowered.startswith(("m", "-")) and not lowered.startswith(("maj", "ma"))
            quality = QUALITY_BY_NAME["min" if minor else "maj"]
            raw_suffix = suffix
    if m.group(3):
        bass = parse_note_name(m.group(3))
        assert bass is not None
        return _with_bass(root, quality, (bass.pc - root.pc) % 12, None, bass, raw_suffix)
    return ChordSpec(root, quality, raw_suffix=raw_suffix)


def _with_bass(root: NoteName, quality: Quality, semis: int, steps: int | None,
               bass_name: NoteName | None, raw_suffix: str | None = None) -> ChordSpec:
    if semis % 12 == 0:  # "C/C" is just C
        return ChordSpec(root, quality, raw_suffix=raw_suffix)
    return ChordSpec(root, quality, semis % 12, steps, bass_name, raw_suffix)


def parse_chord(label: str) -> ChordSpec | None:
    """Parse either a Harte label or a display symbol."""
    try:
        return parse_harte(label)
    except ChordParseError:
        return parse_symbol(label)


# --------------------------------------------------------------------------- #
# Spelling chords for a key
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class SpelledChord:
    symbol: str
    root: str | None
    quality: str
    bass: str | None
    simple: str
    spec: ChordSpec | None = field(default=None, compare=False)


NO_CHORD_SPELLED = SpelledChord(NO_CHORD, None, "N", None, NO_CHORD, None)


def _bass_letter_steps(semitones: int, quality: Quality) -> int:
    """Letter distance from the root for a bass given only in semitones."""
    if semitones == 6:  # b5 in diminished / 7b5 chords, otherwise #4 (#11)
        return 4 if 7 not in quality.pcs and 6 in quality.pcs else 3
    if semitones == 8:  # #5 in augmented chords, otherwise b6 (b13)
        return 4 if quality.family == "aug" else 5
    return {1: 1, 2: 1, 3: 2, 4: 2, 5: 3, 7: 4, 9: 5, 10: 6, 11: 6}[semitones % 12]


def _simplify(name: NoteName, key: Key) -> NoteName:
    """A slash bass spelled by its interval: no double accidentals, and B#/E#/Cb/Fb only
    when the key (with minor's raised 6th/7th) has them (G#7/B# in C# minor)."""
    if abs(name.alter) >= 2 or (name in _ODD_NAMES and name not in key._diatonic_names()):
        return key.spell(name.pc)
    return name


def _chord_root(name: NoteName, key: Key) -> NoteName:
    """A chord root as a chart reader expects it: B#/E#/Cb/Fb only where the key's own
    scale has them (E#dim in F# major, Cb in Gb major). Elsewhere, e.g. on the raised
    6th of G# minor, the chord reads "Fm", not "E#m"."""
    if abs(name.alter) >= 2 or (name in _ODD_NAMES and name not in key.scale()):
        return plain_name(name.pc, prefer_flats=key.fifths < 0)
    return name


def spell_chord(spec: ChordSpec | None, key: Key) -> SpelledChord:
    """Spell a chord for ``key``: root by scale degree, slash bass by interval from the root."""
    if spec is None:
        return NO_CHORD_SPELLED
    root = _chord_root(key.spell(spec.root_pc), key)
    bass: NoteName | None = None
    if spec.bass_pc is not None:
        assert spec.bass_semitones is not None
        steps = spec.bass_letter_steps
        if steps is None:
            steps = _bass_letter_steps(spec.bass_semitones, spec.quality)
        # Spell the bass by its interval above the root (D7/F#, not D7/Gb).
        bass = _simplify(root.shifted(steps, spec.bass_semitones), key)
    suffix = spec.raw_suffix if spec.raw_suffix is not None else spec.quality.suffix
    symbol = f"{root}{suffix}" + (f"/{bass}" if bass else "")
    simple = f"{root}{SIMPLE_SUFFIX[spec.quality.family]}"
    return SpelledChord(symbol, str(root), spec.quality.name if spec.raw_suffix is None else "other",
                        str(bass) if bass else None, simple, spec)


def chord_pitch_classes(spec: ChordSpec) -> list[int]:
    """Absolute pitch classes of a chord, root first."""
    return sorted({(spec.root_pc + p) % 12 for p in spec.quality.pcs}, key=lambda p: (p - spec.root_pc) % 12)
