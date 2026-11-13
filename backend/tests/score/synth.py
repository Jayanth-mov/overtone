"""Synthetic songs for the score-builder tests.

A song is written as musical truth (beats, bars, chords and melody positions in
beats, lyrics per note) and rendered into the tool-output files of spec §4.2 in
seconds, optionally with tempo drift, timing jitter and early note releases,
the way real models would report them. Expected ticks come straight from the
truth: beat ``b`` (counted from the first beat of the music, pickup included)
is tick ``b * beat_ticks``.
"""

from __future__ import annotations

import json
import math
import random
from dataclasses import dataclass, field
from pathlib import Path

from overtone.schema import ScoreOverrides, Song


def tool(name: str, model: str | None = None) -> dict:
    return {"name": name, "version": "test", "model": model or f"test-{name}", "device": "cpu", "elapsed_s": 0.0}


@dataclass
class SNote:
    beat: float  # from the first beat of the music (pickup included)
    dur: float  # beats
    midi: int
    lyric: str | None = None  # expected lyric on the note in the score ("beau-", "_", "love")
    cents: float = 0.0


@dataclass
class SynthSong:
    bpm: float = 120.0
    numerator: int = 4
    denominator: int = 4
    pickup_beats: int = 0
    n_bars: int = 8  # complete bars after the pickup
    lead_in_s: float = 0.0
    tail_s: float = 1.0
    drift: float = 0.0  # relative tempo change per beat (0.003 = 0.3 % slower each beat)
    chords: list[tuple[float, str]] = field(default_factory=list)  # (beat, Harte label)
    melody: list[SNote] = field(default_factory=list)
    # Words in singing order: (text, indices of its melody notes); lines are split by None.
    words: list[tuple[str, list[int]] | None] = field(default_factory=list)
    sections: list[tuple[int, str]] = field(default_factory=list)  # (first bar incl. pickup bar, label)
    key: tuple[str, str] = ("C", "major")
    key_confidence: float = 0.8
    parts: dict[str, list[tuple[float, float, int, int]]] = field(default_factory=dict)  # beat, dur, midi, vel
    jitter_s: float = 0.0
    release_s: float = 0.03  # singers release this much before the written end
    word_offset_s: float = 0.0  # ASR word-timing error
    seed: int = 1
    title: str = "Synthetic"

    # -- timing ---------------------------------------------------------- #

    @property
    def beat_ticks(self) -> int:
        return 480 * 4 // self.denominator

    @property
    def total_beats(self) -> int:
        return self.pickup_beats + self.n_bars * self.numerator

    def spb(self, k: int) -> float:
        return 60.0 / self.bpm * (1.0 + self.drift) ** k

    def beat_time(self, b: float) -> float:
        k = math.floor(b)
        t = self.lead_in_s + sum(self.spb(i) for i in range(k)) if k > 0 else self.lead_in_s + k * self.spb(0)
        return t + (b - k) * self.spb(max(k, 0))

    @property
    def music_end_s(self) -> float:
        return self.beat_time(self.total_beats)

    @property
    def duration_s(self) -> float:
        return self.music_end_s + self.tail_s

    def tick(self, beat: float) -> int:
        return int(round(beat * self.beat_ticks))

    # -- rendering ------------------------------------------------------- #

    def song(self, **overrides) -> Song:
        song = Song(id="synth", title=self.title, filename="synth.wav", created_at="2026-11-12T00:00:00Z",
                    duration_s=round(self.duration_s, 6))
        if overrides:
            merged = {**song.overrides.model_dump(), **overrides}
            song = song.model_copy(update={"overrides": ScoreOverrides.model_validate(merged)})
        return song

    def write(self, song_dir: Path, *, skip: tuple[str, ...] = ()) -> None:
        rng = random.Random(self.seed)

        def jit(scale: float = 1.0) -> float:
            return (rng.random() * 2 - 1) * self.jitter_s * scale

        a = song_dir / "analysis"
        a.mkdir(parents=True, exist_ok=True)

        def put(name: str, obj: dict) -> None:
            if name.split(".")[0] not in skip and name not in skip:
                (a / f"{name}.json").write_text(json.dumps(obj))

        beats = [round(self.beat_time(k), 6) for k in range(self.total_beats)]
        downbeats = [beats[k] for k in range(self.pickup_beats, self.total_beats, self.numerator)]
        put("beats", {"tool": tool("rhythm", "beat_this"), "beats": beats, "downbeats": downbeats})

        if self.sections:
            spans = []
            for i, (bar, label) in enumerate(self.sections):
                first_full = 1 if self.pickup_beats else 0  # score bar index of the first full bar
                start_beat = 0 if bar == 0 else self.pickup_beats + (bar - first_full) * self.numerator
                nxt = self.sections[i + 1][0] if i + 1 < len(self.sections) else None
                end_beat = (self.total_beats if nxt is None
                            else self.pickup_beats + (nxt - (1 if self.pickup_beats else 0)) * self.numerator)
                spans.append({"start": round(self.beat_time(start_beat), 6), "end": round(self.beat_time(end_beat), 6),
                              "label": label})
            put("sections", {"tool": tool("rhythm", "ssm"), "sections": spans})

        if self.chords:
            spans = []
            first = self.beat_time(self.chords[0][0])
            if first > 0:
                spans.append({"start": 0.0, "end": round(first, 6), "label": "N", "confidence": 0.9})
            for i, (beat, label) in enumerate(self.chords):
                end = self.chords[i + 1][0] if i + 1 < len(self.chords) else self.total_beats
                spans.append({"start": round(self.beat_time(beat), 6), "end": round(self.beat_time(end), 6),
                              "label": label, "confidence": 0.85})
            spans.append({"start": round(self.music_end_s, 6), "end": round(self.duration_s, 6), "label": "N",
                          "confidence": 0.9})
            put("chords", {"tool": tool("harmony", "btc"), "chords": spans})

        put("key", {"tool": tool("harmony", "key-profile"), "tonic": self.key[0], "mode": self.key[1],
                    "confidence": self.key_confidence, "alternatives": []})

        notes = []
        hop = 0.01
        frames = int(self.duration_s / hop) + 1
        hz = [0.0] * frames
        conf = [0.0] * frames
        for n in self.melody:
            start = self.beat_time(n.beat) + jit()
            end = self.beat_time(n.beat + n.dur) - self.release_s + jit(0.5)
            pitch = n.midi + n.cents / 100
            notes.append({"start": round(start, 6), "end": round(end, 6), "midi": n.midi, "pitch": round(pitch, 4),
                          "confidence": 0.9})
            f = 440.0 * 2 ** ((pitch - 69) / 12)
            for k in range(int(math.ceil(start / hop)), min(frames, int(end / hop) + 1)):
                hz[k] = round(f, 3)
                conf[k] = 0.9
        if self.melody:
            put("melody", {"tool": tool("vocals", "swiftf0"), "f0": {"hop_s": hop, "t0_s": 0.0, "hz": hz,
                                                                    "confidence": conf}, "notes": notes})

        if self.words:
            segments = []
            cur: list[dict] = []
            for item in self.words + [None]:
                if item is None:
                    if cur:
                        segments.append({"start": cur[0]["start"], "end": cur[-1]["end"],
                                         "text": " ".join(w["text"] for w in cur), "words": cur})
                    cur = []
                    continue
                text, idx = item
                s = notes[idx[0]]["start"] + self.word_offset_s
                e = notes[idx[-1]]["end"] + self.word_offset_s
                cur.append({"start": round(s, 6), "end": round(e, 6), "text": text, "confidence": 0.85})
            put("lyrics", {"tool": tool("vocals", "whisper"), "language": "en", "segments": segments})

        for part, pnotes in self.parts.items():
            raw = []
            for beat, dur, midi, vel in pnotes:
                raw.append({"start": round(self.beat_time(beat) + jit(0.3), 6),
                            "end": round(self.beat_time(beat + dur) - 0.02, 6), "midi": midi, "velocity": vel})
            put(f"notes.{part}", {"tool": tool("notes", "basic-pitch"), "part": part, "notes": raw, "pedal": []})


# --------------------------------------------------------------------------- #
# Ready-made songs
# --------------------------------------------------------------------------- #


def pop_song(**kw) -> SynthSong:
    """4/4, one-beat pickup, verse/chorus structure with lyrics, a triplet and a melisma."""
    s = SynthSong(bpm=100, numerator=4, pickup_beats=1, n_bars=26, key=("G", "major"), **kw)
    prog_v = ["G:maj", "D:maj/3", "E:min7", "C:maj7"]
    prog_c = ["C:maj", "G:maj", "D:maj", "E:min"]
    intro, verse, chorus = 2, 4, 4
    layout = (["I"] * intro + ["V"] * verse + ["C"] * chorus + ["V"] * verse + ["C"] * chorus + ["B"] * 2
              + ["C"] * chorus + ["O"] * 2)
    assert len(layout) == s.n_bars
    chords: list[tuple[float, str]] = []
    for bar, kind in enumerate(layout):
        beat = s.pickup_beats + bar * 4
        if kind in ("I", "V", "O"):
            chords.append((beat, prog_v[bar % 4]))
        elif kind == "C":
            chords.append((beat, prog_c[bar % 4]))
        else:
            chords.append((beat, "A:min7"))
            chords.append((beat + 2, "D:7"))
    s.chords = chords
    s.sections = [(0, "a"), (3, "b"), (7, "c"), (11, "b"), (15, "c"), (19, "d"), (21, "c"), (25, "e")]

    melody: list[SNote] = []
    words: list[tuple[str, list[int]] | None] = []

    def add(beat: float, dur: float, midi: int, lyric: str | None) -> int:
        melody.append(SNote(beat, dur, midi, lyric))
        return len(melody) - 1

    verse_words = [
        # line 1: two-note word, 1, 1, two-note word, 1 ; line 2: three-note word, 1, triplet melisma
        (("Walk-", "ing"), ("down",), ("the",), ("emp-", "ty"), ("road,",),
         ("beau-", "ti-", "ful"), ("and",), ("slow",)),
        (("Run-", "ning"), ("through",), ("the",), ("si-", "lent"), ("town,",),
         ("won-", "der-", "ful"), ("and",), ("slow.",)),
    ]

    def verse_lines(first_bar: int, n: int) -> None:
        b0 = s.pickup_beats + first_bar * 4
        w = verse_words[n]
        i1 = add(b0 + 0, 1, 67, w[0][0])
        i2 = add(b0 + 1, 0.5, 69, w[0][1])
        i3 = add(b0 + 1.5, 0.5, 71, w[1][0])
        i4 = add(b0 + 2, 1, 72, w[2][0])
        i5 = add(b0 + 3, 0.5, 71, w[3][0])
        i6 = add(b0 + 3.5, 0.5, 69, w[3][1])
        i7 = add(b0 + 4, 2, 67, w[4][0])
        text = ["".join(x.rstrip("-") for x in word) for word in w]
        words.extend([(text[0], [i1, i2]), (text[1], [i3]), (text[2], [i4]), (text[3], [i5, i6]),
                      (text[4], [i7]), None])
        j1 = add(b0 + 8, 1, 64, w[5][0])
        j2 = add(b0 + 9, 0.5, 66, w[5][1])
        j3 = add(b0 + 9.5, 0.5, 67, w[5][2])
        j4 = add(b0 + 10, 1, 69, w[6][0])
        # triplet beat: three 8th-note triplets on "slow" (a melisma)
        j5 = add(b0 + 11, 1 / 3, 71, w[7][0])
        j6 = add(b0 + 11 + 1 / 3, 1 / 3, 69, "_")
        j7 = add(b0 + 11 + 2 / 3, 1 / 3, 67, "_")
        words.extend([(text[5], [j1, j2, j3]), (text[6], [j4]), (text[7], [j5, j6, j7]), None])

    def chorus_lines(first_bar: int) -> None:
        # "Sing it loud tonight / sing it all night long"
        b0 = s.pickup_beats + first_bar * 4
        k1 = add(b0 + 0, 1, 74, "Sing")
        k2 = add(b0 + 1, 1, 72, "it")
        k3 = add(b0 + 2, 1, 71, "loud")
        k4 = add(b0 + 3, 1, 72, "to-")
        k5 = add(b0 + 4, 3, 74, "night")
        words.extend([("Sing", [k1]), ("it", [k2]), ("loud", [k3]), ("tonight", [k4, k5]), None])
        m1 = add(b0 + 8, 1, 74, "sing")
        m2 = add(b0 + 9, 1, 72, "it")
        m3 = add(b0 + 10, 1, 71, "all")
        m4 = add(b0 + 11, 1, 69, "night")
        m5 = add(b0 + 12, 2, 67, "long")
        words.extend([("sing", [m1]), ("it", [m2]), ("all", [m3]), ("night", [m4]), ("long", [m5]), None])

    # Pickup into the first verse: "Oh" on the pickup beat.
    add(0, 1, 62, None)
    verse_lines(2, 0)
    chorus_lines(6)
    verse_lines(10, 1)
    chorus_lines(14)
    # Bridge: one line, different words.
    b0 = s.pickup_beats + 18 * 4
    q1 = add(b0, 2, 76, "Ci-")
    q2 = add(b0 + 2, 2, 74, "ty")
    q3 = add(b0 + 4, 4, 72, "lights")
    words.extend([("City", [q1, q2]), ("lights", [q3]), None])
    chorus_lines(20)
    s.melody = melody
    s.words = words
    s.parts = {
        "bass": [(s.pickup_beats + bar * 4 + beat, 1, 43 + (bar % 4), 90) for bar in range(s.n_bars)
                 for beat in (0, 2)],
        "piano": [(s.pickup_beats + bar * 4, 4, m, 70) for bar in range(s.n_bars) for m in (55, 59, 62)],
    }
    return s


def waltz_song(**kw) -> SynthSong:
    s = SynthSong(bpm=150, numerator=3, pickup_beats=0, n_bars=8, key=("D", "minor"), **kw)
    labels = ["D:min", "A:7", "D:min", "G:min", "C:maj", "F:maj", "A:7", "D:min"]
    s.chords = [(bar * 3, lb) for bar, lb in enumerate(labels)]
    s.melody = [SNote(bar * 3 + b, d, m) for bar, row in enumerate([
        [(0, 2, 62), (2, 1, 64)], [(0, 1, 61), (1, 1, 64), (2, 1, 67)], [(0, 3, 65)],
        [(0, 1.5, 67), (1.5, 0.5, 69), (2, 1, 70)],
        [(0, 2, 72), (2, 1, 70)], [(0, 2, 69), (2, 0.5, 67), (2.5, 0.5, 65)], [(0, 1, 64), (1, 1, 61), (2, 1, 57)],
        [(0, 3, 62)]]) for b, d, m in row]
    return s
