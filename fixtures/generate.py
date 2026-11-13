#!/usr/bin/env python3
"""Generate Overtone's synthetic test songs with exact ground truth.

Two short songs are composed in code, written as MIDI, rendered part by part
with the FluidSynth command-line synthesiser and the MuseScore_General SoundFont,
and summed into a mix.  Every fixture folder gets::

    mix.flac           44.1 kHz, stereo, 16-bit; peak -1 dBFS
    stems/<stem>.flac  one file per part; the stems add up to mix.flac exactly
    song.mid           the composition (type-1 MIDI, one track per stem)
    truth.json         ground truth in seconds of mix.flac (schema: fixtures/README.md)

Run from the project root (FluidSynth and the SoundFont must be installed, see
fixtures/README.md)::

    . scripts/env.sh && uv run --project backend python fixtures/generate.py

Options: ``--only synth_pop`` / ``--only synth_waltz`` builds one fixture,
``--out DIR`` writes somewhere other than ``fixtures/`` (the determinism test
uses it), ``--keep-work`` keeps the raw FluidSynth renders in ``.cache/fixtures``.

The output is deterministic: humanisation uses seeded ``random.Random`` streams,
FluidSynth renders 32-bit float with no dithering, and the stems are quantised
by this script, not by the audio library.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import re
import shutil
import subprocess
import sys
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path

import mido
import numpy as np
import soundfile as sf
from scipy import signal

ROOT = Path(__file__).resolve().parent.parent
FIXTURES_DIR = ROOT / "fixtures"
SOUNDFONT = ROOT / "models" / "soundfonts" / "MuseScore_General.sf3"
SOUNDFONT_URL = "https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf3"
WORK_ROOT = ROOT / ".cache" / "fixtures"

SR = 44100
PPQ = 960  # MIDI ticks per quarter note in song.mid (0.65 ms at 96 BPM)
TRUTH_VERSION = 1
CANONICAL_STEMS = ("vocals", "drums", "bass", "guitar", "piano", "other")
MIX_PEAK_DBFS = -1.0
INT16_FULL_SCALE = 32768  # int16 sample = round(float * 32768); soundfile reads it back as int / 32768
FADE_OUT_S = 0.3  # cosine fade at the very end of the file, applied identically to every stem

# FluidSynth settings pinned explicitly so a change of defaults cannot silently alter the fixtures.
FLUIDSYNTH_SETTINGS = {
    "synth.gain": "0.5",
    "synth.polyphony": "256",
    "synth.cpu-cores": "1",
    "synth.reverb.room-size": "0.2",
    "synth.reverb.damp": "0.0",
    "synth.reverb.width": "0.5",
    "synth.reverb.level": "0.9",
    "synth.chorus.nr": "3",
    "synth.chorus.level": "2.0",
    "synth.chorus.speed": "0.3",
    "synth.chorus.depth": "8.0",
}

# General MIDI percussion keys (channel 10).
KICK, SIDE_STICK, SNARE, CLOSED_HH, OPEN_HH, CRASH, CLAVES = 36, 37, 38, 42, 46, 49, 75
LOW_TOM, LOW_MID_TOM, HI_MID_TOM, HI_TOM = 45, 47, 48, 50
DRUM_CHANNEL = 9


# --------------------------------------------------------------------------- #
# Pitch and chord helpers
# --------------------------------------------------------------------------- #

_PITCH_CLASS = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
_NOTE_RE = re.compile(r"^([A-G])(#|b)?(-?\d)$")
HARTE_RE = re.compile(r"^(N|[A-G](#|b)?:(maj|min|7|maj7|min7))$")
QUALITY_INTERVALS = {
    "maj": (0, 4, 7),
    "min": (0, 3, 7),
    "7": (0, 4, 7, 10),
    "maj7": (0, 4, 7, 11),
    "min7": (0, 3, 7, 10),
}


def pc_of(name: str) -> int:
    """Pitch class of a note or chord-root name such as "F#" or "Bb"."""
    pc = _PITCH_CLASS[name[0]]
    if name[1:] == "#":
        pc += 1
    elif name[1:] == "b":
        pc -= 1
    elif name[1:]:
        raise ValueError(f"bad pitch name {name!r}")
    return pc % 12


def note(name: str) -> int:
    """MIDI number of a note name: "C4" -> 60, "F#3" -> 54, "Bb4" -> 70."""
    m = _NOTE_RE.match(name)
    if not m:
        raise ValueError(f"bad note name {name!r}")
    letter, accidental, octave = m.groups()
    return 12 * (int(octave) + 1) + pc_of(letter + (accidental or ""))


def notes(names: str) -> tuple[int, ...]:
    return tuple(note(n) for n in names.split())


def chord_root(label: str) -> int:
    return pc_of(label.split(":")[0])


def chord_pcs(label: str) -> set[int]:
    root, quality = label.split(":")
    return {(pc_of(root) + i) % 12 for i in QUALITY_INTERVALS[quality]}


def in_range(pc: int, low: int) -> int:
    """The MIDI note with pitch class ``pc`` in [low, low + 11]."""
    return low + (pc - low) % 12


def check_voicing(label: str, midis: Iterable[int], *, allow_rootless: bool = False) -> None:
    """Fail loudly if a hand-written voicing contains a note outside its chord."""
    pcs = {m % 12 for m in midis}
    if not pcs <= chord_pcs(label):
        raise ValueError(f"voicing {sorted(midis)} has notes outside {label}")
    if not allow_rootless and chord_root(label) not in pcs:
        raise ValueError(f"voicing {sorted(midis)} lacks the root of {label}")


# --------------------------------------------------------------------------- #
# Song model
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class Grid:
    """The musical grid: constant tempo and meter, optional pickup, silent lead-in.

    "Beats" count from the first beat of the music (the pickup, when there is one).
    In song.mid, tick 0 is the start of a complete first bar, so a one-beat pickup in
    3/4 sits on the third beat of MIDI bar 0 and every MIDI bar line is a real one.
    """

    bpm: float
    beats_per_bar: int
    pickup_beats: int
    n_bars: int  # complete bars after the pickup
    lead_in_s: float
    tail_s: float

    @property
    def tempo_us(self) -> int:
        return mido.bpm2tempo(self.bpm)

    @property
    def spb(self) -> float:
        """Seconds per beat, exactly as the MIDI tempo meta event encodes it."""
        return self.tempo_us / 1e6

    @property
    def total_beats(self) -> int:
        return self.pickup_beats + self.n_bars * self.beats_per_bar

    @property
    def midi_beat_offset(self) -> int:
        return (self.beats_per_bar - self.pickup_beats) % self.beats_per_bar

    @property
    def midi_offset_s(self) -> float:
        """Add to a song.mid time (seconds) to get the time in mix.flac."""
        return self.lead_in_s - self.midi_beat_offset * self.spb

    @property
    def music_end_s(self) -> float:
        return self.lead_in_s + self.total_beats * self.spb

    @property
    def num_samples(self) -> int:
        return round((self.music_end_s + self.tail_s) * SR)

    def bar_beat(self, bar: int, beat: float = 0.0) -> float:
        """Beat index of a position in complete bar ``bar`` (0-based)."""
        return self.pickup_beats + bar * self.beats_per_bar + beat

    def tick(self, music_s: float) -> int:
        """MIDI tick of a time in seconds from the first beat."""
        return round((music_s / self.spb + self.midi_beat_offset) * PPQ)

    def beat_tick(self, beat: float) -> int:
        return round((beat + self.midi_beat_offset) * PPQ)

    def mix_s(self, tick: int) -> float:
        """Time in mix.flac of a MIDI tick."""
        return (tick / PPQ - self.midi_beat_offset) * self.spb + self.lead_in_s

    def beat_mix_s(self, beat: float) -> float:
        return self.lead_in_s + beat * self.spb


@dataclass
class NoteEvent:
    on: int  # MIDI tick
    off: int  # MIDI tick
    midi: int
    velocity: int


@dataclass
class Part:
    stem: str  # canonical stem name; also the MIDI track name
    instrument: str  # SoundFont preset name, for humans
    program: int  # General MIDI program, 0-based
    channel: int
    pan: int = 64
    reverb: int = 40  # CC91 send
    chorus: int = 0  # CC93 send
    loudness_lu: float = 0.0  # mix balance: target loudness relative to the vocals stem
    monophonic: bool = False
    notes: list[NoteEvent] = field(default_factory=list)
    bends: list[tuple[int, int]] = field(default_factory=list)  # (tick, pitch-wheel value)


@dataclass
class Song:
    slug: str
    title: str
    grid: Grid
    key_tonic: str
    key_mode: str
    key_signature: str  # mido key name: "G", "Dm"
    chart: list[str]  # Harte chord label of every complete bar
    sections: list[tuple[str, int, int]]  # (label, first bar, end bar exclusive); the first includes the pickup
    parts: list[Part]
    melody_range: tuple[int, int]


class Performer:
    """Turns notated positions into humanised MIDI ticks, deterministically.

    Each part gets its own seeded stream, so editing one part never changes the
    timing of another.  Only ``random.Random.random()`` is used, whose sequence
    Python guarantees across versions for a given seed.
    """

    def __init__(self, grid: Grid, seed: str) -> None:
        self.grid = grid
        self.rng = random.Random(seed)

    def jitter(self, sd: float) -> float:
        """Approximately normal (sum of three uniforms), standard deviation ``sd``, bounded to 3 sd."""
        u = self.rng.random() + self.rng.random() + self.rng.random() - 1.5
        return 2.0 * sd * u

    def note(
        self,
        beat: float,
        dur_beats: float,
        midi: int,
        velocity: int,
        *,
        timing_sd: float = 0.005,
        vel_sd: float = 4.0,
        gap_s: float = 0.0,
        min_dur_s: float = 0.04,
    ) -> NoteEvent:
        g = self.grid
        on_s = beat * g.spb + self.jitter(timing_sd)
        off_s = (beat + dur_beats) * g.spb - gap_s + self.jitter(timing_sd * 0.5)
        off_s = max(off_s, on_s + min_dur_s)
        vel = int(min(127, max(1, round(velocity + self.jitter(vel_sd)))))
        return NoteEvent(max(0, g.tick(on_s)), max(1, g.tick(off_s)), midi, vel)

    def hit(self, beat: float, key: int, velocity: int, *, dur_beats: float = 0.25) -> NoteEvent:
        return self.note(beat, dur_beats, key, velocity, timing_sd=0.003, vel_sd=5.0)


def parse_melody(bars: list[str], beats_per_bar: int, first_bar_beats: int | None = None) -> list[tuple[float, float, int | None]]:
    """Parse a compact melody: one string per bar; tokens ``D4:0.5`` (note:beats) or ``r1.5`` (rest).

    Returns (offset_beats, dur_beats, midi or None) tuples and checks that each bar
    adds up to the meter (``first_bar_beats`` for a pickup bar).
    """
    out: list[tuple[float, float, int | None]] = []
    pos = 0.0
    for i, bar in enumerate(bars):
        start = pos
        for tok in bar.split():
            if tok.startswith("r"):
                dur, midi = float(tok[1:]), None
            else:
                name, dur_text = tok.split(":")
                dur, midi = float(dur_text), note(name)
            out.append((pos, dur, midi))
            pos += dur
        expected = first_bar_beats if (i == 0 and first_bar_beats is not None) else beats_per_bar
        if abs((pos - start) - expected) > 1e-9:
            raise ValueError(f"melody bar {i} {bar!r} lasts {pos - start} beats, expected {expected}")
    return out


def add_melody(part: Part, perf: Performer, bars: list[str], start_beat: float, *, velocity: int, first_bar_beats: int | None = None) -> None:
    grid = perf.grid
    for offset, dur, midi in parse_melody(bars, grid.beats_per_bar, first_bar_beats):
        if midi is None:
            continue
        beat = start_beat + offset
        on_downbeat = (beat - grid.pickup_beats) % grid.beats_per_bar == 0
        part.notes.append(
            perf.note(beat, dur, midi, velocity + (6 if on_downbeat else 0), timing_sd=0.010, vel_sd=3.0, gap_s=0.05)
        )


def resolve_overlaps(part: Part, grid: Grid, *, gap_s: float = 0.010) -> None:
    """Make the note list playable as MIDI and, for one-voice parts, strictly monophonic.

    Monophonic parts: each note ends at least ``gap_s`` before the next starts.
    Polyphonic parts: a note ends before the same pitch is struck again (MIDI cannot
    represent two overlapping notes of one pitch on one channel).
    """
    gap = max(1, round(gap_s / grid.spb * PPQ))
    part.notes.sort(key=lambda n: (n.on, n.midi))
    if part.monophonic:
        for a, b in zip(part.notes, part.notes[1:]):
            if b.on <= a.on:
                raise ValueError(f"{part.stem}: two notes start together in a monophonic part")
            a.off = min(a.off, b.on - gap)
    else:
        last: dict[int, NoteEvent] = {}
        for n in part.notes:
            prev = last.get(n.midi)
            if prev is not None and prev.off > n.on - gap:
                prev.off = n.on - gap
            last[n.midi] = n
    for n in part.notes:
        if n.off - n.on < gap:
            raise ValueError(f"{part.stem}: note {n} became too short while resolving overlaps")


def vocal_bends(part: Part, grid: Grid, *, rate_hz: float = 5.5, depth_cents: float = 28.0,
                delay_s: float = 0.18, ramp_s: float = 0.25, min_note_s: float = 0.45,
                scoop_cents: float = -30.0, scoop_s: float = 0.03, step_s: float = 0.010) -> None:
    """Singer-like pitch bends: a small scoop into phrase-initial notes and delayed vibrato on long notes.

    The bends never move the centre of a note, so the ground-truth MIDI pitch stays exact.
    Pitch-bend range is the GM default (+-2 semitones = 8192 units per 200 cents).
    """
    bends: list[tuple[int, int]] = []
    prev_off = None
    for n in part.notes:
        dur_s = (n.off - n.on) / PPQ * grid.spb
        phrase_start = prev_off is None or (n.on - prev_off) / PPQ * grid.spb > 0.25
        prev_off = n.off
        if not phrase_start and dur_s < min_note_s:
            continue
        last_value = None
        steps = int(dur_s / step_s)
        for k in range(steps + 1):
            t = k * step_s
            cents = 0.0
            if phrase_start:
                cents += scoop_cents * math.exp(-t / scoop_s)
            if dur_s >= min_note_s:
                depth = depth_cents * min(1.0, max(0.0, (t - delay_s) / ramp_s)) * min(1.0, max(0.0, (dur_s - t) / 0.1))
                cents += depth * math.sin(2 * math.pi * rate_hz * max(0.0, t - delay_s))
            value = int(round(cents * 8192 / 200))
            if value != last_value:
                bends.append((n.on + round(t / grid.spb * PPQ), value))
                last_value = value
        if last_value != 0:
            bends.append((n.off, 0))
    part.bends = sorted(bends, key=lambda b: b[0])  # stable: keeps the reset-to-0 after a same-tick bend


# --------------------------------------------------------------------------- #
# Fixture A: synth pop, 4/4, 96 BPM, G major
# --------------------------------------------------------------------------- #

POP_CHART = (
    ["G:maj", "E:min", "C:maj", "D:maj"]  # Intro (chords only)
    + ["G:maj", "E:min", "C:maj", "D:maj"] * 2  # Verse
    + ["C:maj", "G:maj", "D:maj", "E:min", "C:maj", "G:maj", "D:7", "E:min"]  # Chorus
    + ["C:maj7", "G:maj"]  # Outro
)
POP_SECTIONS = [("Intro", 0, 4), ("Verse", 4, 12), ("Chorus", 12, 20), ("Outro", 20, 22)]

POP_VERSE = [
    "r0.5 D4:0.5 G4:0.5 G4:0.5 A4:0.5 B4:1 A4:0.5",  # G
    "G4:1 E4:1.5 r1.5",  # Em
    "r0.5 E4:0.5 G4:0.5 G4:0.5 A4:0.5 C5:1 B4:0.5",  # C
    "A4:1.5 F#4:0.5 D4:1 r1",  # D
    "r0.5 D4:0.5 G4:0.5 B4:0.5 D5:1 B4:0.5 A4:0.5",  # G
    "G4:0.5 E4:1 G4:1 r1.5",  # Em
    "r0.5 E4:0.5 D4:0.5 C4:0.5 G3:1 A3:0.5 C4:0.5",  # C
    "D4:1.5 E4:0.5 F#4:1 r1",  # D
]
POP_CHORUS = [
    "E5:1 D5:0.5 C5:1 B4:0.5 C5:1",  # C
    "D5:1.5 B4:0.5 G4:1 r0.5 G4:0.5",  # G
    "A4:0.5 B4:0.5 A4:0.5 F#4:1 D4:0.5 A4:1",  # D
    "B4:1 G4:1 E4:1 r1",  # Em
    "E5:1 D5:0.5 C5:1 D5:0.5 E5:1",  # C
    "D5:1 B4:0.5 D5:1.5 r0.5 B4:0.5",  # G
    "C5:1 A4:0.5 F#4:1 A4:0.5 C5:1",  # D7
    "B4:3 r1",  # Em
]

# Right-hand piano voicings in close position.
POP_PIANO_MID = {
    "G:maj": "B3 D4 G4", "E:min": "B3 E4 G4", "C:maj": "C4 E4 G4", "D:maj": "A3 D4 F#4",
    "D:7": "A3 C4 F#4", "C:maj7": "B3 E4 G4",
}
POP_PIANO_HIGH = {
    "C:maj": "E4 G4 C5", "G:maj": "D4 G4 B4", "D:maj": "D4 F#4 A4", "E:min": "E4 G4 B4", "D:7": "D4 F#4 A4 C5",
}
# Steel-string guitar shapes, strings low E to high e (None = not played).
POP_GUITAR = {
    "C:maj": [None, "C3", "E3", "G3", "C4", "E4"],  # x32010
    "G:maj": ["G2", "B2", "D3", "G3", "B3", "G4"],  # 320003
    "D:maj": [None, None, "D3", "A3", "D4", "F#4"],  # xx0232
    "E:min": ["E2", "B2", "E3", "G3", "B3", "E4"],  # 022000
    "D:7": [None, None, "D3", "A3", "C4", "F#4"],  # xx0212
}
POP_STRINGS = {
    "G:maj": "G3 B3 D4", "E:min": "G3 B3 E4", "C:maj": "G3 C4 E4", "D:maj": "F#3 A3 D4",
    "D:7": "F#3 A3 C4", "C:maj7": "G3 B3 E4",
}


def compose_synth_pop() -> Song:
    grid = Grid(bpm=96, beats_per_bar=4, pickup_beats=0, n_bars=len(POP_CHART), lead_in_s=0.5, tail_s=1.5)
    bb = grid.bar_beat
    slug = "synth_pop"

    vocals = Part("vocals", "Voice Oohs", 53, 0, pan=64, reverb=45, loudness_lu=0.0, monophonic=True)
    drums = Part("drums", "Standard drum kit", 0, DRUM_CHANNEL, pan=64, reverb=25, loudness_lu=-1.5)
    bass = Part("bass", "Fingered Bass", 33, 1, pan=64, reverb=8, loudness_lu=-3.0, monophonic=True)
    guitar = Part("guitar", "Steel String Guitar", 25, 3, pan=80, reverb=30, chorus=10, loudness_lu=-7.0)
    piano = Part("piano", "Grand Piano", 0, 2, pan=52, reverb=35, loudness_lu=-6.0)
    other = Part("other", "Warm Pad", 89, 4, pan=64, reverb=40, loudness_lu=-11.0)

    # Vocals: verse (bars 5-12) and chorus (bars 13-20); the intro and outro are instrumental.
    pv = Performer(grid, f"{slug}:vocals")
    add_melody(vocals, pv, POP_VERSE, bb(4), velocity=88)
    add_melody(vocals, pv, POP_CHORUS, bb(12), velocity=102)

    # Drums.
    pd = Performer(grid, f"{slug}:drums")
    for bar in range(grid.n_bars):
        b = bb(bar)
        hits: list[tuple[float, int, int]] = []
        eighths_hh = [(i * 0.5, CLOSED_HH, 62 if i % 2 == 0 else 46) for i in range(8)]
        quarters_hh = [(i, CLOSED_HH, 58) for i in range(4)]
        if bar < 2:  # intro, "chords only": no drums
            pass
        elif bar < 4:  # drums come in quietly: kick and quarter-note hats, then a snare pickup
            hits += [(0, KICK, 92), (2, KICK, 86)] + quarters_hh
            if bar == 3:
                hits += [(3, SNARE, 78), (3.5, SNARE, 94)]
        elif bar < 12:  # verse groove; it builds from quarter-note hats to eighths halfway through
            hits += [(0, KICK, 102), (1.5, KICK, 84), (2, KICK, 98), (1, SNARE, 100)]
            hats = quarters_hh if bar < 8 else eighths_hh
            if bar == 11:  # fill into the chorus
                hits += [h for h in hats if h[0] < 3]
                hits += [(3, SNARE, 72), (3.25, SNARE, 80), (3.5, SNARE, 88), (3.75, SNARE, 98)]
            else:
                hits += hats + [(3, SNARE, 100)]
        elif bar < 20:  # chorus groove, busier, open hat on the "and" of 4 every other bar
            hits += [(0, KICK, 106), (1.5, KICK, 88), (2, KICK, 104), (2.5, KICK, 84), (1, SNARE, 106)]
            if bar == 12:
                hits.append((0, CRASH, 104))
            if bar == 19:  # tom fill into the outro
                hits += [h for h in eighths_hh if h[0] < 3]
                hits += [(3, HI_TOM, 96), (3.25, HI_MID_TOM, 94), (3.5, LOW_MID_TOM, 96), (3.75, LOW_TOM, 100)]
            else:
                hits += [(3, SNARE, 106)]
                if bar % 2 == 0:
                    hits += eighths_hh
                else:
                    hits += [h for h in eighths_hh if h[0] != 3.5] + [(3.5, OPEN_HH, 64)]
        elif bar == grid.n_bars - 2:  # first outro bar
            hits += eighths_hh + [(0, KICK, 100), (2, KICK, 96), (1, SNARE, 96), (3, SNARE, 96)]
        else:  # final bar: one hit, let it ring
            hits += [(0, CRASH, 108), (0, KICK, 108)]
        for beat, key, vel in hits:
            dur = 3.0 if key == CRASH else (0.5 if key == OPEN_HH else 0.25)
            drums.notes.append(pd.hit(b + beat, key, vel, dur_beats=dur))

    # Bass: roots and fifths.
    pb = Performer(grid, f"{slug}:bass")
    for bar, label in enumerate(POP_CHART):
        root = in_range(chord_root(label), note("C2"))
        fifth = root + 7
        if bar < 2:
            pattern: list[tuple[float, float, int]] = []
        elif bar == 2:
            pattern = [(0, 4, root)]
        elif bar == 3:
            pattern = [(0, 2, root), (2, 1, fifth), (3, 1, root)]
        elif 12 <= bar < 20:  # chorus: driving eighths
            pattern = [(i * 0.5, 0.5, fifth if i in (4, 5) else root) for i in range(8)]
        elif bar == grid.n_bars - 1:
            pattern = [(0, 4, root)]
        else:  # verse and first outro bar
            pattern = [(0, 1.5, root), (1.5, 0.5, root), (2, 1, fifth), (3, 0.5, root), (3.5, 0.5, fifth)]
        for beat, dur, midi in pattern:
            gap = 0.06 if dur <= 0.5 else 0.03
            bass.notes.append(pb.note(bb(bar, beat), dur, midi, 92 if beat == 0 else 84, timing_sd=0.005, gap_s=gap))

    # Piano: broken chords in the intro and outro, syncopated block chords in the verse,
    # quarter-note chords with left-hand octaves in the chorus.
    pp = Performer(grid, f"{slug}:piano")
    for bar, label in enumerate(POP_CHART):
        lh = in_range(chord_root(label), note("G2"))
        mid = notes(POP_PIANO_MID[label])
        check_voicing(label, mid + (lh,), allow_rootless=True)
        bar_end = bb(bar + 1)
        if bar < 4 or bar == grid.n_bars - 2:  # broken chords, notes held (as if pedalled) to the bar end
            arp = (lh,) + mid
            for i, idx in enumerate((0, 1, 2, 3, 2, 1, 2, 3)):
                beat = bb(bar, i * 0.5)
                piano.notes.append(pp.note(beat, bar_end - beat, arp[idx], 64 if i % 2 == 0 else 56, gap_s=0.04))
        elif bar < 12:  # verse
            piano.notes.append(pp.note(bb(bar), 3.8, lh, 70, gap_s=0.02))
            for beat, dur in ((0, 1.0), (1.5, 1.0), (3, 0.9)):
                for m in mid:
                    piano.notes.append(pp.note(bb(bar, beat), dur, m, 66, timing_sd=0.004))
        elif bar < 20:  # chorus
            high = notes(POP_PIANO_HIGH[label])
            check_voicing(label, high)
            for beat in (0, 2):
                for m in (lh - 12, lh):
                    piano.notes.append(pp.note(bb(bar, beat), 1.9, m, 78, timing_sd=0.004))
            for beat in range(4):
                for m in high:
                    piano.notes.append(pp.note(bb(bar, beat), 0.9, m, 80 if beat == 0 else 72, timing_sd=0.004))
        else:  # final chord
            for m in (lh - 12, lh) + mid:
                piano.notes.append(pp.note(bb(bar), 4, m, 80, timing_sd=0.003, gap_s=0.02))

    # Guitar: acoustic strums in the chorus only (D D U U D U), each string rings until it is struck again.
    pg = Performer(grid, f"{slug}:guitar")
    strikes: dict[int, list[tuple[int, int, int, int]]] = {}  # string -> (on_tick, midi, velocity, latest off_tick)
    for bar in range(12, 20):
        label = POP_CHART[bar]
        shape = [note(n) if n else None for n in POP_GUITAR[label]]
        check_voicing(label, [m for m in shape if m is not None])
        bar_end_tick = grid.tick((bb(bar + 1)) * grid.spb - 0.03)
        for beat, direction in ((0, "D"), (1, "D"), (1.5, "U"), (2.5, "U"), (3, "D"), (3.5, "U")):
            strings = [s for s, m in enumerate(shape) if m is not None]
            if direction == "U":
                strings = [s for s in strings if s >= 2][::-1]
            stagger = 0.009 if direction == "D" else 0.007
            base_s = bb(bar, beat) * grid.spb + pg.jitter(0.005)
            vel0 = 84 if direction == "D" else 64
            if beat == 0:
                vel0 += 6
            for k, s in enumerate(strings):
                on = max(0, grid.tick(base_s + k * stagger + pg.jitter(0.0015)))
                vel = int(min(127, max(1, round(vel0 - 2 * k + pg.jitter(3.0)))))
                strikes.setdefault(s, []).append((on, shape[s], vel, bar_end_tick))
    gap_ticks = round(0.015 / grid.spb * PPQ)
    for s, seq in strikes.items():
        seq.sort()
        for i, (on, midi, vel, latest_off) in enumerate(seq):
            off = latest_off if i + 1 == len(seq) else min(latest_off, seq[i + 1][0] - gap_ticks)
            guitar.notes.append(NoteEvent(on, off, midi, vel))

    # Pad ("other"): sustained chords; notes shared by consecutive chords are held, not re-struck.
    ps = Performer(grid, f"{slug}:other")
    held: dict[int, NoteEvent] = {}
    for bar, label in enumerate(POP_CHART):
        voicing = set(notes(POP_STRINGS[label]))
        check_voicing(label, voicing, allow_rootless=True)
        end_tick = grid.beat_tick(bb(bar + 1)) - (0 if bar == grid.n_bars - 1 else round(0.03 / grid.spb * PPQ))
        for m in list(held):
            if m not in voicing:
                other.notes.append(held.pop(m))
        for m in sorted(voicing):
            if m in held:
                held[m].off = end_tick
            else:
                n = ps.note(bb(bar), 4, m, 66, timing_sd=0.008)
                n.off = end_tick
                held[m] = n
    other.notes.extend(held.values())

    parts = [vocals, drums, bass, guitar, piano, other]
    for p in parts:
        resolve_overlaps(p, grid)
    vocal_bends(vocals, grid)
    return Song(slug, "Synth Pop (Overtone fixture A)", grid, "G", "major", "G", POP_CHART, POP_SECTIONS, parts,
                melody_range=(note("G3"), note("E5")))


# --------------------------------------------------------------------------- #
# Fixture B: synth waltz, 3/4, 126 BPM, D minor, one-beat pickup
# --------------------------------------------------------------------------- #

WALTZ_PROGRESSION = ["D:min", "A:7", "D:min", "G:min", "C:maj", "F:maj", "A:7", "D:min"]
WALTZ_CHART = WALTZ_PROGRESSION * 2 + ["G:min", "A:7", "D:min"]
WALTZ_SECTIONS = [("Verse", 0, 8), ("Verse", 8, 16), ("Outro", 16, 19)]
WALTZ_MELODY = [
    "A3:1",  # pickup
    "D4:2 E4:0.5 F4:0.5",  # Dm
    "E4:1 C#4:1 A3:1",  # A7
    "F4:2 E4:0.5 D4:0.5",  # Dm
    "G4:1 A4:0.5 Bb4:0.5 r1",  # Gm (breath)
    "C5:2 Bb4:0.5 A4:0.5",  # C
    "A4:2 G4:0.5 F4:0.5",  # F
    "E4:1 G4:1 C#4:1",  # A7
    "D4:1 r1 A3:1",  # Dm (breath; A3 leads into the second verse)
    "F4:1 A4:1 D5:1",  # Dm
    "C#5:2 A4:1",  # A7
    "D5:1.5 A4:0.5 F4:1",  # Dm
    "G4:1 Bb4:1 r1",  # Gm (breath)
    "E5:2 D5:0.5 C5:0.5",  # C
    "A4:2 C5:1",  # F
    "A4:1 G4:1 E4:1",  # A7
    "D4:2 r1",  # Dm
    "Bb4:2 A4:1",  # Gm
    "G4:1 E4:1 C#4:1",  # A7
    "D4:3",  # Dm (final chord)
]
WALTZ_PIANO = {"D:min": "D4 F4 A4", "A:7": "C#4 E4 G4", "G:min": "D4 G4 Bb4", "C:maj": "E4 G4 C5", "F:maj": "F4 A4 C5"}


def compose_synth_waltz() -> Song:
    grid = Grid(bpm=126, beats_per_bar=3, pickup_beats=1, n_bars=len(WALTZ_CHART), lead_in_s=0.5, tail_s=1.5)
    bb = grid.bar_beat
    slug = "synth_waltz"
    last_bar = grid.n_bars - 1

    vocals = Part("vocals", "Voice Oohs", 53, 0, pan=64, reverb=50, loudness_lu=0.0, monophonic=True)
    drums = Part("drums", "Standard drum kit", 0, DRUM_CHANNEL, pan=64, reverb=30, loudness_lu=-11.0)
    bass = Part("bass", "Acoustic Bass", 32, 1, pan=64, reverb=10, loudness_lu=-5.0, monophonic=True)
    piano = Part("piano", "Grand Piano", 0, 2, pan=56, reverb=40, loudness_lu=-4.0)

    add_melody(vocals, Performer(grid, f"{slug}:vocals"), WALTZ_MELODY, 0, velocity=96, first_bar_beats=1)

    # Light percussion: kick on 1, cross-stick on 2 and 3 (a little louder in the second verse).
    pd = Performer(grid, f"{slug}:drums")
    for bar in range(grid.n_bars):
        if bar == last_bar:
            hits = [(0, KICK, 84), (0, CRASH, 76)]
        else:
            lift = 8 if 8 <= bar < 16 else 0
            hits = [(0, KICK, 74 + lift), (1, SIDE_STICK, 56 + lift), (2, SIDE_STICK, 48 + lift)]
        for beat, key, vel in hits:
            drums.notes.append(pd.hit(bb(bar, beat), key, vel, dur_beats=2.5 if key == CRASH else 0.25))

    # Bass: root on 1, fifth on 3.
    pb = Performer(grid, f"{slug}:bass")
    for bar, label in enumerate(WALTZ_CHART):
        root = in_range(chord_root(label), note("A1"))
        if bar == last_bar:
            pattern = [(0, 3, root)]
        else:
            pattern = [(0, 2, root), (2, 1, root + 7)]
        for beat, dur, midi in pattern:
            bass.notes.append(pb.note(bb(bar, beat), dur, midi, 90 if beat == 0 else 80, gap_s=0.04))

    # Piano: oom-pah-pah (left-hand root on 1, right-hand chord on 2 and 3).
    pp = Performer(grid, f"{slug}:piano")
    for bar, label in enumerate(WALTZ_CHART):
        lh = in_range(chord_root(label), note("F2"))
        rh = notes(WALTZ_PIANO[label])
        check_voicing(label, rh + (lh,))
        louder = 6 if 8 <= bar < 16 else 0
        if bar == last_bar:
            for m in (lh - 12, lh) + rh:
                piano.notes.append(pp.note(bb(bar), 3, m, 78, timing_sd=0.003, gap_s=0.02))
            continue
        piano.notes.append(pp.note(bb(bar), 1, lh, 80 + louder, gap_s=0.05))
        for beat in (1, 2):
            for m in rh:
                piano.notes.append(pp.note(bb(bar, beat), 0.8, m, 60 + louder, timing_sd=0.004))

    parts = [vocals, drums, bass, piano]
    for p in parts:
        resolve_overlaps(p, grid)
    vocal_bends(vocals, grid)
    return Song(slug, "Synth Waltz (Overtone fixture B)", grid, "D", "minor", "Dm", WALTZ_CHART, WALTZ_SECTIONS, parts,
                melody_range=(note("A3"), note("E5")))


FIXTURES: dict[str, Callable[[], Song]] = {"synth_pop": compose_synth_pop, "synth_waltz": compose_synth_waltz}


# --------------------------------------------------------------------------- #
# MIDI
# --------------------------------------------------------------------------- #


def _track(events: list[tuple[int, int, mido.Message | mido.MetaMessage]], end_tick: int) -> mido.MidiTrack:
    """Build a track from absolute-tick events; ``order`` breaks ties within a tick."""
    track = mido.MidiTrack()
    last = 0
    for tick, _, msg in sorted(events, key=lambda e: (e[0], e[1])):
        track.append(msg.copy(time=tick - last))
        last = tick
    if end_tick < last:
        raise ValueError("end of track before the last event")
    track.append(mido.MetaMessage("end_of_track", time=end_tick - last))
    return track


def conductor_track(song: Song, end_tick: int, *, annotate: bool) -> mido.MidiTrack:
    g = song.grid
    ev: list[tuple[int, int, mido.Message | mido.MetaMessage]] = [
        (0, 0, mido.MetaMessage("track_name", name=song.title)),
        (0, 1, mido.MetaMessage("time_signature", numerator=g.beats_per_bar, denominator=4,
                                clocks_per_click=24, notated_32nd_notes_per_beat=8)),
        (0, 2, mido.MetaMessage("key_signature", key=song.key_signature)),
        (0, 3, mido.MetaMessage("set_tempo", tempo=g.tempo_us)),
    ]
    if annotate:
        for i, (label, start_bar, _) in enumerate(song.sections):
            tick = g.beat_tick(0 if i == 0 else g.bar_beat(start_bar))
            ev.append((tick, 4, mido.MetaMessage("marker", text=label)))
        for start_beat, _, label in chord_spans(song):
            ev.append((g.beat_tick(start_beat), 5, mido.MetaMessage("text", text=label)))
    return _track(ev, end_tick)


def part_track(part: Part, end_tick: int) -> mido.MidiTrack:
    ch = part.channel
    ev: list[tuple[int, int, mido.Message | mido.MetaMessage]] = [
        (0, 0, mido.MetaMessage("track_name", name=part.stem)),
        (0, 0, mido.MetaMessage("instrument_name", name=part.instrument)),
    ]
    setup = [(7, 100), (11, 127), (10, part.pan), (91, part.reverb), (93, part.chorus)]
    if ch != DRUM_CHANNEL:
        ev.append((0, 1, mido.Message("program_change", channel=ch, program=part.program)))
        setup = [(101, 0), (100, 0), (6, 2), (38, 0), (101, 127), (100, 127)] + setup  # bend range +-2 semitones
    for i, (cc, value) in enumerate(setup):
        ev.append((0, 2 + i, mido.Message("control_change", channel=ch, control=cc, value=value)))
    # Within a tick: note-offs, then pitch bends, then note-ons.
    for n in part.notes:
        ev.append((n.off, 100, mido.Message("note_off", channel=ch, note=n.midi, velocity=0)))
        ev.append((n.on, 300, mido.Message("note_on", channel=ch, note=n.midi, velocity=n.velocity)))
    for tick, value in part.bends:
        ev.append((tick, 200, mido.Message("pitchwheel", channel=ch, pitch=max(-8192, min(8191, value)))))
    return _track(ev, end_tick)


def end_tick_of(song: Song) -> int:
    g = song.grid
    last_off = max(n.off for p in song.parts for n in p.notes)
    return max(last_off, g.tick(g.music_end_s - g.lead_in_s + g.tail_s))


def write_song_midi(song: Song, path: Path) -> None:
    end = end_tick_of(song)
    mid = mido.MidiFile(type=1, ticks_per_beat=PPQ)
    mid.tracks.append(conductor_track(song, end, annotate=True))
    for part in song.parts:
        mid.tracks.append(part_track(part, end))
    _atomic(path, mid.save)


def write_part_midi(song: Song, part: Part, path: Path) -> None:
    end = end_tick_of(song)
    mid = mido.MidiFile(type=1, ticks_per_beat=PPQ)
    mid.tracks.append(conductor_track(song, end, annotate=False))
    mid.tracks.append(part_track(part, end))
    mid.save(path)


# --------------------------------------------------------------------------- #
# Rendering
# --------------------------------------------------------------------------- #


def fluidsynth_binary() -> str:
    exe = shutil.which("fluidsynth")
    if not exe:
        raise SystemExit("fluidsynth not found on PATH. Install it with: brew install fluid-synth")
    return exe


def fluidsynth_version() -> str:
    out = subprocess.run([fluidsynth_binary(), "--version"], capture_output=True, text=True, check=False).stdout
    m = re.search(r"version\s+(\S+)", out)
    return m.group(1) if m else "unknown"


def render_midi(midi_path: Path, wav_path: Path, *, effects: bool = True) -> np.ndarray:
    """Render a MIDI file to 32-bit float stereo at 44.1 kHz and return it as (samples, 2) float64."""
    cmd = [fluidsynth_binary(), "-n", "-i", "-q", "-r", str(SR), "-O", "float", "-T", "wav", "-F", str(wav_path)]
    for key, value in FLUIDSYNTH_SETTINGS.items():
        cmd += ["-o", f"{key}={value}"]
    if not effects:
        cmd += ["-R", "0", "-C", "0"]
    cmd += [str(SOUNDFONT), str(midi_path)]
    wav_path.unlink(missing_ok=True)
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0 or not wav_path.exists():
        raise RuntimeError(f"fluidsynth failed ({proc.returncode}): {proc.stderr.strip() or proc.stdout.strip()}")
    audio, sr = sf.read(wav_path, dtype="float64", always_2d=True)
    if sr != SR or audio.shape[1] != 2:
        raise RuntimeError(f"unexpected render format: {sr} Hz, {audio.shape[1]} channels")
    return audio


def measure_latency(song: Song, work: Path) -> int:
    """Samples between a MIDI event and the first sample of its sound in FluidSynth's file renderer.

    FluidSynth's MIDI player dispatches events on 64-sample block boundaries and the voice
    starts one block later, so the delay is 65..129 samples (1.5-2.9 ms) depending on where
    the event falls within a block.  We render claves hits (they decay to digital silence in
    0.1 s, so each onset is the first non-zero sample) at many sub-block phases with
    the fixture's own tempo and resolution and take the median; shifting every stem by it
    leaves at most about +-0.75 ms of error in the ground truth.
    """
    g = song.grid
    events: list[tuple[int, int, mido.Message | mido.MetaMessage]] = []
    hit_ticks = [PPQ * (1 + 2 * k) + 7 * k for k in range(16)]  # 2 beats apart, varying sub-block phase
    for t in hit_ticks:
        events.append((t, 1, mido.Message("note_on", channel=DRUM_CHANNEL, note=CLAVES, velocity=110)))
        events.append((t + PPQ // 8, 0, mido.Message("note_off", channel=DRUM_CHANNEL, note=CLAVES, velocity=0)))
    end = hit_ticks[-1] + 4 * PPQ
    mid = mido.MidiFile(type=1, ticks_per_beat=PPQ)
    tempo = _track([(0, 0, mido.MetaMessage("set_tempo", tempo=g.tempo_us))], end)
    mid.tracks.extend([tempo, _track(events, end)])
    midi_path, wav_path = work / "latency.mid", work / "latency.wav"
    mid.save(midi_path)
    audio = np.abs(render_midi(midi_path, wav_path, effects=False)).max(axis=1)
    wav_path.unlink(missing_ok=True)
    delays = []
    for t in hit_ticks:
        expected = t / PPQ * g.spb * SR
        lo, hi = int(expected) - 400, int(expected) + 1200
        if np.any(audio[lo - 4000 : lo] != 0):
            raise RuntimeError("latency calibration: previous hit still sounding")
        first = lo + int(np.argmax(audio[lo:hi] > 0))
        delays.append(first - expected)
    spread = max(delays) - min(delays)
    latency = int(round(float(np.median(delays))))
    if not (0 <= latency <= 400) or spread > 160:
        raise RuntimeError(f"latency calibration out of range: median {latency}, spread {spread:.0f} samples")
    return latency


def align(render: np.ndarray, song: Song, latency: int) -> np.ndarray:
    """Place a render on the mix timeline: mix time = MIDI time + midi_offset_s, minus the render latency."""
    n = song.grid.num_samples
    shift = latency - round(song.grid.midi_offset_s * SR)  # out[i] = render[i + shift]
    out = np.zeros((n, 2), dtype=np.float64)
    src_lo = max(0, shift)
    dst_lo = max(0, -shift)
    count = min(n - dst_lo, len(render) - src_lo)
    if count > 0:
        out[dst_lo : dst_lo + count] = render[src_lo : src_lo + count]
    if shift > 0 and np.any(render[:shift] != 0):
        raise RuntimeError("render has sound before the lead-in would start")
    return out


# --------------------------------------------------------------------------- #
# Loudness and mixing
# --------------------------------------------------------------------------- #


def _k_weighting(sr: int) -> list[tuple[np.ndarray, np.ndarray]]:
    """ITU-R BS.1770 K-weighting (pre-filter shelf + RLB high-pass), designed for any sample rate."""
    # High shelf: +4 dB above ~1.5 kHz.
    gain_db, q, fc = 4.0, 1 / math.sqrt(2), 1500.0
    a_ = 10 ** (gain_db / 40)
    w0 = 2 * math.pi * fc / sr
    alpha = math.sin(w0) / (2 * q)
    cw = math.cos(w0)
    b_shelf = np.array([
        a_ * ((a_ + 1) + (a_ - 1) * cw + 2 * math.sqrt(a_) * alpha),
        -2 * a_ * ((a_ - 1) + (a_ + 1) * cw),
        a_ * ((a_ + 1) + (a_ - 1) * cw - 2 * math.sqrt(a_) * alpha),
    ])
    a_shelf = np.array([
        (a_ + 1) - (a_ - 1) * cw + 2 * math.sqrt(a_) * alpha,
        2 * ((a_ - 1) - (a_ + 1) * cw),
        (a_ + 1) - (a_ - 1) * cw - 2 * math.sqrt(a_) * alpha,
    ])
    # High-pass at 38 Hz.
    q, fc = 0.5, 38.0
    w0 = 2 * math.pi * fc / sr
    alpha = math.sin(w0) / (2 * q)
    cw = math.cos(w0)
    b_hp = np.array([(1 + cw) / 2, -(1 + cw), (1 + cw) / 2])
    a_hp = np.array([1 + alpha, -2 * cw, 1 - alpha])
    return [(b_shelf / a_shelf[0], a_shelf / a_shelf[0]), (b_hp / a_hp[0], a_hp / a_hp[0])]


def integrated_loudness(x: np.ndarray) -> float:
    """Gated loudness (LUFS) per BS.1770: 400 ms blocks, 75 % overlap, -70 LUFS absolute and -10 LU relative gates."""
    y = x
    for b, a in _k_weighting(SR):
        y = signal.lfilter(b, a, y, axis=0)
    block, hop = int(0.4 * SR), int(0.1 * SR)
    count = (len(y) - block) // hop + 1
    if count <= 0:
        return float("-inf")
    csum = np.concatenate([np.zeros((1, y.shape[1])), np.cumsum(y * y, axis=0)])
    starts = np.arange(count) * hop
    z = ((csum[starts + block] - csum[starts]) / block).sum(axis=1)
    loud = -0.691 + 10 * np.log10(np.maximum(z, 1e-30))
    gate = loud > -70
    if not gate.any():
        return float("-inf")
    rel = -0.691 + 10 * math.log10(z[gate].mean()) - 10
    gate &= loud > rel
    return float(-0.691 + 10 * math.log10(z[gate].mean()))


def db(x: float) -> float:
    return 20 * math.log10(x) if x > 0 else float("-inf")


def level_stats(x: np.ndarray) -> dict[str, float]:
    """RMS and peak in dBFS over the whole file (all channels), plus gated loudness."""
    rms = float(np.sqrt(np.mean(x * x)))
    peak = float(np.max(np.abs(x)))
    return {"rms_dbfs": round(db(rms), 2), "peak_dbfs": round(db(peak), 2), "loudness_lufs": round(integrated_loudness(x), 2)}


def quantize(x: np.ndarray) -> np.ndarray:
    q = np.round(x * INT16_FULL_SCALE)
    if q.max() > 32767 or q.min() < -32768:
        raise RuntimeError("stem clips after normalisation")
    return q.astype(np.int16)


# --------------------------------------------------------------------------- #
# Ground truth
# --------------------------------------------------------------------------- #


def chord_spans(song: Song) -> list[tuple[float, float, str]]:
    """(start beat, end beat, Harte label) per chord, with repeated chords merged."""
    g = song.grid
    spans: list[tuple[float, float, str]] = []
    for bar, label in enumerate(song.chart):
        start, end = g.bar_beat(bar), g.bar_beat(bar + 1)
        if spans and spans[-1][2] == label:
            spans[-1] = (spans[-1][0], end, label)
        else:
            spans.append((start, end, label))
    return spans


def _r(t: float) -> float:
    return round(t, 6)


def build_truth(song: Song, levels: dict, latency: int, sf_sha: str, fs_version: str) -> dict:
    g = song.grid
    beats = [_r(g.beat_mix_s(b)) for b in range(g.total_beats)]
    downbeats = [_r(g.beat_mix_s(g.bar_beat(bar))) for bar in range(g.n_bars)]
    duration = g.num_samples / SR

    sections = []
    for i, (label, start_bar, end_bar) in enumerate(song.sections):
        start_beat = 0 if i == 0 else g.bar_beat(start_bar)
        sections.append({"start": _r(g.beat_mix_s(start_beat)), "end": _r(g.beat_mix_s(g.bar_beat(end_bar))), "label": label})

    chords = []
    spans = chord_spans(song)
    first = g.beat_mix_s(spans[0][0])
    if first > 0:
        chords.append({"start": 0.0, "end": _r(first), "label": "N"})
    for start, end, label in spans:
        chords.append({"start": _r(g.beat_mix_s(start)), "end": _r(g.beat_mix_s(end)), "label": label})
    if g.music_end_s < duration:
        chords.append({"start": _r(g.music_end_s), "end": _r(duration), "label": "N"})

    by_stem = {p.stem: p for p in song.parts}

    def note_list(part: Part, with_velocity: bool) -> list[dict]:
        out = []
        for n in sorted(part.notes, key=lambda n: (n.on, n.midi)):
            d = {"start": _r(g.mix_s(n.on)), "end": _r(g.mix_s(n.off)), "midi": n.midi}
            if with_velocity:
                d["velocity"] = n.velocity
            out.append(d)
        return out

    stems = [s for s in CANONICAL_STEMS if s in by_stem]
    return {
        "version": TRUTH_VERSION,
        "title": song.title,
        "duration_s": _r(duration),
        "num_samples": g.num_samples,
        "sample_rate": SR,
        "tempo_bpm": float(g.bpm),
        "time_signature": {"numerator": g.beats_per_bar, "denominator": 4},
        "pickup_beats": g.pickup_beats,
        "lead_in_s": g.lead_in_s,
        "key": {"tonic": song.key_tonic, "mode": song.key_mode},
        "beats": beats,
        "downbeats": downbeats,
        "sections": sections,
        "chords": chords,
        "melody": note_list(by_stem["vocals"], with_velocity=False),
        "parts": {s: note_list(by_stem[s], with_velocity=True) for s in ("piano", "bass", "guitar", "other") if s in by_stem},
        "stems": stems,
        "midi_offset_s": _r(g.midi_offset_s),
        "instruments": {p.stem: {"program": p.program, "preset": p.instrument, "channel": p.channel} for p in song.parts},
        "levels": levels,
        "generator": {
            "script": "fixtures/generate.py",
            "soundfont": SOUNDFONT.name,
            "soundfont_sha256": sf_sha,
            "fluidsynth": fs_version,
            "render_latency_samples": latency,
        },
    }


# --------------------------------------------------------------------------- #
# Build
# --------------------------------------------------------------------------- #


def _atomic(path: Path, write: Callable[[Path], object]) -> None:
    tmp = path.with_name(f".tmp-{path.name}")
    write(tmp)
    tmp.replace(path)


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def write_flac(path: Path, data: np.ndarray) -> None:
    _atomic(path, lambda p: sf.write(p, data, SR, format="FLAC", subtype="PCM_16", compression_level=1.0))


def validate_song(song: Song) -> None:
    g = song.grid
    if len(song.chart) != g.n_bars:
        raise ValueError("chord chart length does not match the bar count")
    for label in song.chart:
        if not HARTE_RE.match(label):
            raise ValueError(f"not a Harte label: {label}")
    lo, hi = song.melody_range
    vocals = next(p for p in song.parts if p.stem == "vocals")
    for a, b in zip(vocals.notes, vocals.notes[1:]):
        if a.off > b.on:
            raise ValueError("melody is not monophonic")
    for n in vocals.notes:
        if not lo <= n.midi <= hi:
            raise ValueError(f"melody note {n.midi} outside {lo}-{hi}")
    end = g.tick(g.music_end_s - g.lead_in_s)
    for p in song.parts:
        for n in p.notes:
            if not (0 <= n.on < n.off <= end):
                raise ValueError(f"{p.stem}: note {n} outside the song")


def build(slug: str, out_root: Path, keep_work: bool) -> dict:
    song = FIXTURES[slug]()
    validate_song(song)
    g = song.grid
    out = out_root / slug
    (out / "stems").mkdir(parents=True, exist_ok=True)
    work = WORK_ROOT / slug
    work.mkdir(parents=True, exist_ok=True)

    write_song_midi(song, out / "song.mid")
    latency = measure_latency(song, work)

    # Render every part on its own, then place it on the mix timeline.
    renders: dict[str, np.ndarray] = {}
    for part in song.parts:
        midi_path, wav_path = work / f"{part.stem}.mid", work / f"{part.stem}.wav"
        write_part_midi(song, part, midi_path)
        renders[part.stem] = align(render_midi(midi_path, wav_path), song, latency)
        if not keep_work:
            wav_path.unlink(missing_ok=True)
            midi_path.unlink(missing_ok=True)

    # Fade the very end identically on every part (keeps the stems summing to the mix).
    fade = int(FADE_OUT_S * SR)
    ramp = 0.5 * (1 + np.cos(np.linspace(0, math.pi, fade)))[:, None]
    for x in renders.values():
        x[-fade:] *= ramp

    # Balance: bring each part to its loudness target relative to the vocals, then
    # peak-normalise the sum to -1 dBFS and apply that same gain to every stem.
    raw_loudness = {stem: integrated_loudness(x) for stem, x in renders.items()}
    ref = raw_loudness["vocals"]
    balance = {p.stem: 10 ** ((ref + p.loudness_lu - raw_loudness[p.stem]) / 20) for p in song.parts}
    mix = sum(balance[s] * x for s, x in renders.items())
    norm = 10 ** (MIX_PEAK_DBFS / 20) / float(np.max(np.abs(mix)))
    stems_q = {s: quantize(norm * balance[s] * x) for s, x in renders.items()}
    mix_q32 = sum(q.astype(np.int32) for q in stems_q.values())
    if mix_q32.max() > 32767 or mix_q32.min() < -32768:
        raise RuntimeError("mix clips after quantisation")
    mix_q = mix_q32.astype(np.int16)

    stem_names = [s for s in CANONICAL_STEMS if s in stems_q]
    write_flac(out / "mix.flac", mix_q)
    for s in stem_names:
        write_flac(out / "stems" / f"{s}.flac", stems_q[s])
    for s in CANONICAL_STEMS:  # drop stems a previous version of this fixture had
        if s not in stems_q:
            (out / "stems" / f"{s}.flac").unlink(missing_ok=True)

    # Read everything back and check the stems really add up to the mix.
    mix_back, sr = sf.read(out / "mix.flac", dtype="float64", always_2d=True)
    stem_back = {s: sf.read(out / "stems" / f"{s}.flac", dtype="float64", always_2d=True)[0] for s in stem_names}
    residual = mix_back - sum(stem_back.values())
    residual_rms = float(np.sqrt(np.mean(residual**2)))
    if sr != SR or len(mix_back) != g.num_samples or residual_rms > 1e-6:
        raise RuntimeError(f"read-back check failed: sr={sr} len={len(mix_back)} residual_rms={residual_rms}")

    levels = {"mix": level_stats(mix_back)}
    levels["stems"] = {s: dict(level_stats(stem_back[s]), gain_db=round(db(norm * balance[s]), 2)) for s in stem_names}
    levels["stems_sum_residual_rms"] = residual_rms

    truth = build_truth(song, levels, latency, _sha256(SOUNDFONT), fluidsynth_version())
    _atomic(out / "truth.json", lambda p: p.write_text(json.dumps(truth, indent=1) + "\n"))
    if not keep_work:
        shutil.rmtree(work, ignore_errors=True)
    return {"slug": slug, "out": out, "truth": truth, "latency": latency}


def print_report(result: dict) -> None:
    t = result["truth"]
    lv = t["levels"]
    print(f"\n{result['slug']}: {t['title']}")
    print(f"  {t['duration_s']:.3f} s, {t['num_samples']} samples, {len(t['beats'])} beats, "
          f"{len(t['downbeats'])} bars, {len(t['melody'])} melody notes, render latency {result['latency']} samples")
    print(f"  stems sum to mix: residual RMS {lv['stems_sum_residual_rms']:.2e}")
    print(f"  {'':8} {'RMS dBFS':>9} {'peak dBFS':>10} {'LUFS':>7} {'gain dB':>8}")
    m = lv["mix"]
    print(f"  {'mix':8} {m['rms_dbfs']:9.2f} {m['peak_dbfs']:10.2f} {m['loudness_lufs']:7.2f}")
    for s, v in lv["stems"].items():
        print(f"  {s:8} {v['rms_dbfs']:9.2f} {v['peak_dbfs']:10.2f} {v['loudness_lufs']:7.2f} {v['gain_db']:8.2f}")
    sizes = sorted((p for p in result["out"].rglob("*") if p.is_file() and not p.name.startswith("._")), key=str)
    total = sum(p.stat().st_size for p in sizes)
    print(f"  files: {len(sizes)}, {total / 1e6:.2f} MB")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--only", choices=sorted(FIXTURES), action="append", help="build only this fixture (repeatable)")
    ap.add_argument("--out", type=Path, default=FIXTURES_DIR, help="output root (default: fixtures/)")
    ap.add_argument("--keep-work", action="store_true", help="keep raw renders in .cache/fixtures/")
    args = ap.parse_args(argv)
    if not SOUNDFONT.exists():
        raise SystemExit(f"SoundFont missing: {SOUNDFONT}\nDownload it with:\n  curl -fL -o '{SOUNDFONT}' {SOUNDFONT_URL}")
    fluidsynth_binary()
    for slug in args.only or list(FIXTURES):
        print_report(build(slug, args.out.resolve(), args.keep_work))
    return 0


if __name__ == "__main__":
    sys.exit(main())
