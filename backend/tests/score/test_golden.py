"""Golden tests: the built score reproduces the ground truth exactly.

* ``fixtures/synth_pop`` and ``fixtures/synth_waltz`` (rendered by the fixtures
  module): their truth.json is converted into tool-output files (spec §4.2), as
  a perfect analysis stage would write them, and the score must reproduce the
  bars, meter, pickup, tempo, key, chords (at the right ticks) and the melody
  quantized exactly to the written rhythm.
* Synthetic songs (tests/score/synth.py) add what the fixtures do not have:
  lyrics, syllables and melismas, triplets, tempo drift, odd meters and noisy
  timing.
"""

from __future__ import annotations

import io
import json
import math
from pathlib import Path

import mido
import pytest

from overtone.schema import Song
from overtone.score import build_score, to_chordpro, to_midi
from overtone.score.invariants import check_invariants

from .conftest import PROJECT_ROOT
from .synth import SNote, SynthSong, pop_song, tool, waltz_song
from .test_exports import check_musicxml

FIXTURES = PROJECT_ROOT / "fixtures"
SYMBOLS = {"G:maj": "G", "E:min": "Em", "C:maj": "C", "D:maj": "D", "D:7": "D7", "C:maj7": "Cmaj7",
           "D:min": "Dm", "A:7": "A7", "G:min": "Gm", "F:maj": "F"}
RELEASE_GAP_S = 0.05  # fixtures/generate.py ends sung notes 50 ms before their written end


def write_truth(truth: dict, song_dir: Path) -> Song:
    a = song_dir / "analysis"
    a.mkdir(parents=True, exist_ok=True)

    def put(name: str, obj: dict) -> None:
        (a / f"{name}.json").write_text(json.dumps(obj))

    put("beats", {"tool": tool("rhythm"), "beats": truth["beats"], "downbeats": truth["downbeats"]})
    put("sections", {"tool": tool("rhythm"), "sections": truth["sections"]})
    put("chords", {"tool": tool("harmony"), "chords": [dict(c, confidence=0.9) for c in truth["chords"]]})
    put("key", {"tool": tool("harmony"), **truth["key"], "confidence": 0.8, "alternatives": []})
    put("melody", {"tool": tool("vocals"), "f0": {"hop_s": 0.01, "t0_s": 0.0, "hz": [], "confidence": []},
                   "notes": [dict(n, pitch=float(n["midi"]), confidence=0.9) for n in truth["melody"]]})
    for part, notes in truth["parts"].items():
        put(f"notes.{part}", {"tool": tool("notes"), "part": part, "notes": notes, "pedal": []})
    return Song(id=song_dir.name, title=truth["title"], filename="mix.flac", created_at="2026-11-12T00:00:00Z",
                duration_s=truth["duration_s"])


@pytest.mark.parametrize("name", ["synth_pop", "synth_waltz"])
def test_fixture_golden(name, song_dir):
    path = FIXTURES / name / "truth.json"
    if not path.exists():
        pytest.skip(f"{path} not generated yet")
    t = json.loads(path.read_text())
    score = build_score(song_dir, write_truth(t, song_dir))

    n = t["time_signature"]["numerator"]
    pickup = t["pickup_beats"]
    beats = t["beats"]
    spb = 60.0 / t["tempo_bpm"]

    def tick(seconds: float) -> int:  # truth time -> written tick (tick 0 = first beat of the music)
        return int(round((seconds - beats[0]) / spb * 4)) * 120

    # meter, tempo, key
    assert (score.time_signature.numerator, score.time_signature.denominator) == (n, t["time_signature"]["denominator"])
    assert score.tempo_bpm == t["tempo_bpm"]
    assert (score.key.tonic, score.key.mode) == (t["key"]["tonic"], t["key"]["mode"])

    # bars: the pickup and every bar of the truth, exactly; then only what covers the tail
    truth_bars = ([beats[:pickup]] if pickup else []) + [beats[pickup + k * n: pickup + (k + 1) * n]
                                                         for k in range(len(t["downbeats"]))]
    assert score.bars[0].pickup == (pickup > 0)
    for i, bar_beats in enumerate(truth_bars):
        bar = score.bars[i]
        assert bar.beats_s == pytest.approx(bar_beats, abs=1e-6)
        assert bar.tick == (0 if i == 0 else pickup * 480 + (i - (1 if pickup else 0)) * n * 480)
        assert bar.ticks == len(bar_beats) * 480
    extra = score.bars[len(truth_bars):]
    assert score.bars[-1].end_s >= t["duration_s"]
    assert not extra or extra[-1].start_s < t["duration_s"]
    for bar in extra:
        assert bar.end_s - bar.start_s == pytest.approx(n * spb, abs=1e-5)
    assert [b.start_s for b in score.bars if not b.pickup][:len(t["downbeats"])] == pytest.approx(t["downbeats"])

    # chords at the right ticks
    want = [(tick(c["start"]), tick(c["end"]) - tick(c["start"]), SYMBOLS[c["label"]])
            for c in t["chords"] if c["label"] != "N"]
    assert [(c.tick, c.dur, c.symbol) for c in score.chords] == want

    # melody: onsets on the written 8th-note grid; written ends = performed release + 50 ms
    want = []
    for note in t["melody"]:
        on, end = tick(note["start"]), tick(note["end"] + RELEASE_GAP_S)
        assert abs((note["start"] - beats[0]) / spb * 480 - on) < 40  # truth sits within 40 ticks of the grid
        want.append((on, end - on, note["midi"]))
    assert [(m.tick, m.dur, m.midi) for m in score.melody] == want

    # sections from the truth labels (verses numbered when repeated)
    labels = [s["label"] for s in t["sections"]]
    if labels.count("Verse") > 1:
        k = iter(range(1, 99))
        labels = [f"Verse {next(k)}" if lb == "Verse" else lb for lb in labels]
    assert [s.label for s in score.sections] == labels
    assert score.sections[-1].end_bar == len(score.bars)

    # parts: every note kept (the fixtures are clean), bass one note at a time
    for part, notes in t["parts"].items():
        assert len(score.parts[part]) == len(notes)

    assert check_invariants(score) == []
    assert score.warnings == []
    assert set(score.sources) == {"rhythm", "harmony", "melody", "notes"}
    check_musicxml(score)
    mid = mido.MidiFile(file=io.BytesIO(to_midi(score)), charset="utf-8")
    assert len(mid.tracks) == 2 + len(t["parts"]) + 1
    assert mid.length == pytest.approx(score.bars[-1].end_s, abs=0.01)  # MIDI time is audio time
    assert to_chordpro(score).count("{start_of") == len(t["sections"])


# --------------------------------------------------------------------------- #
# Synthetic goldens
# --------------------------------------------------------------------------- #


def expected_melody(s: SynthSong):
    return [(s.tick(n.beat), s.tick(n.beat + n.dur) - s.tick(n.beat), n.midi, n.lyric) for n in s.melody]


def built(s: SynthSong, song_dir: Path, **overrides):
    s.write(song_dir)
    return build_score(song_dir, s.song(**overrides))


@pytest.mark.parametrize("variant", [
    {},
    {"jitter_s": 0.02},
    {"jitter_s": 0.02, "word_offset_s": 0.15},
    {"drift": 0.002, "jitter_s": 0.015},
    {"drift": -0.0015, "word_offset_s": -0.12, "lead_in_s": 1.3},
])
def test_synthetic_pop_golden(variant, song_dir):
    s = pop_song(**variant)
    score = built(s, song_dir)
    assert score.bars[0].pickup and score.bars[0].ticks == 480
    assert score.bars[0].start_s == pytest.approx(s.beat_time(0), abs=1e-6)
    assert [(m.tick, m.dur, m.midi, m.lyric) for m in score.melody] == expected_melody(s)
    assert [x.label for x in score.sections] == ["Intro", "Verse 1", "Chorus", "Verse 2", "Chorus", "Bridge",
                                                 "Chorus", "Outro"]
    assert [ln.text for ln in score.lyrics][:2] == ["Walking down the empty road,", "beautiful and slow"]
    first_word = score.lyrics[0].words[0]
    assert first_word.tick == s.tick(s.pickup_beats + 2 * 4)
    names = {"G:maj": "G", "D:maj/3": "D/F#", "E:min7": "Em7", "C:maj7": "Cmaj7", "C:maj": "C", "D:maj": "D",
             "E:min": "Em", "A:min7": "Am7", "D:7": "D7"}
    ends = [b for b, _ in s.chords[1:]] + [s.total_beats]
    want = [(s.tick(b), s.tick(e) - s.tick(b), names[lb]) for (b, lb), e in zip(s.chords, ends)]
    assert [(c.tick, c.dur, c.symbol) for c in score.chords] == want
    assert want[:4] == [(480, 1920, "G"), (2400, 1920, "D/F#"), (4320, 1920, "Em7"), (6240, 1920, "Cmaj7")]
    assert (score.key.tonic, score.key.fifths) == ("G", 1)
    assert check_invariants(score) == []
    check_musicxml(score)


def test_synthetic_waltz_golden(song_dir):
    s = waltz_song(jitter_s=0.02)
    score = built(s, song_dir)
    assert (score.time_signature.numerator, score.tempo_bpm) == (3, 150.0)
    assert not score.bars[0].pickup
    assert [(m.tick, m.dur, m.midi) for m in score.melody] == [t[:3] for t in expected_melody(s)]
    assert [c.symbol for c in score.chords] == ["Dm", "A7", "Dm", "Gm", "C", "F", "A7", "Dm"]
    assert (score.key.tonic, score.key.mode, score.key.fifths) == ("D", "minor", -1)
    assert check_invariants(score) == []


@pytest.mark.parametrize("numerator,pickup", [(5, 0), (7, 2), (2, 1)])
def test_odd_meters_golden(numerator, pickup, song_dir):
    s = SynthSong(bpm=132, numerator=numerator, pickup_beats=pickup, n_bars=6, jitter_s=0.015)
    s.melody = [SNote(b, 0.5 if b % 2 else 1, 60 + (b * 2) % 12) for b in range(0, s.total_beats - 1, 2)]
    s.chords = [(pickup + k * numerator, "C:maj" if k % 2 == 0 else "G:7") for k in range(6)]
    score = built(s, song_dir)
    assert score.time_signature.numerator == numerator
    assert score.bars[0].pickup == bool(pickup)
    assert [(m.tick, m.dur, m.midi) for m in score.melody] == [t[:3] for t in expected_melody(s)]
    assert [c.tick for c in score.chords] == [s.tick(b) for b, _ in s.chords]
    assert check_invariants(score) == []
    check_musicxml(score)


def test_compound_six_eight_golden(song_dir):
    s = SynthSong(bpm=168, numerator=6, denominator=8, pickup_beats=0, n_bars=6)
    s.melody = [SNote(b, 2 if b % 3 == 0 else 1, 62 + b % 5) for b in range(0, 36, 3)] + \
        [SNote(b + 2, 1, 67) for b in range(0, 36, 3)]
    s.melody.sort(key=lambda n: n.beat)
    s.chords = [(k * 6, "D:maj" if k % 2 == 0 else "A:maj") for k in range(6)]
    score = built(s, song_dir)
    assert (score.time_signature.numerator, score.time_signature.denominator) == (6, 8)
    assert score.bars[1].ticks == 1440
    assert [(m.tick, m.dur) for m in score.melody] == [(s.tick(n.beat), s.tick(n.dur)) for n in s.melody]
    assert check_invariants(score) == []
    check_musicxml(score)


def test_tempo_overrides_rescale_the_grid(song_dir):
    s = pop_song(jitter_s=0.01)
    base = built(s, song_dir)
    double = build_score(song_dir, s.song(tempo_multiplier=2))
    half = build_score(song_dir, s.song(tempo_multiplier=0.5))
    assert double.tempo_bpm == 2 * base.tempo_bpm and half.tempo_bpm == base.tempo_bpm / 2
    # Every melody note keeps its performed time; its written position scales with the beat.
    for a, b in zip(base.melody, double.melody):
        assert (a.start_s, a.midi) == (b.start_s, b.midi)
    by_start = {n.start_s: n for n in double.melody}
    for n in base.melody:
        if n.dur % 120 == 0 and n.tick % 120 == 0:  # 8th-note triplets become quarter-note triplets (not detected)
            assert by_start[n.start_s].dur == 2 * n.dur
            assert by_start[n.start_s].tick == 2 * n.tick
    for score in (double, half):
        assert check_invariants(score) == []
        check_musicxml(score)
        assert math.isclose(score.bars[-1].end_s, max(score.bars[-1].end_s, s.duration_s))


def test_downbeat_shift_and_meter_override(song_dir):
    s = pop_song()
    s.write(song_dir)
    shifted = build_score(song_dir, s.song(downbeat_shift=1))
    assert shifted.bars[0].ticks == 2 * 480  # the pickup grows by one beat
    three = build_score(song_dir, s.song(beats_per_bar=3))
    assert three.time_signature.numerator == 3
    for score in (shifted, three):
        assert check_invariants(score) == []
        check_musicxml(score)
        # performed times survive every grid change
        assert [n.start_s for n in score.melody] == [n.start_s for n in build_score(song_dir, s.song()).melody]


def test_overrides_key_and_edits(song_dir):
    s = pop_song()
    s.write(song_dir)
    plain = build_score(song_dir, s.song())
    target = plain.chords[2]
    note = plain.melody[1]
    score = build_score(song_dir, s.song(key={"tonic": "E", "mode": "minor"},
                                         chord_edits=[{"tick": target.tick, "symbol": "Bm7"}],
                                         lyric_edits=[{"note_tick": note.tick, "text": "Talk-"}]))
    assert (score.key.tonic, score.key.mode, score.key.fifths, score.key.confidence) == ("E", "minor", 1, 1.0)
    assert score.chords[2].symbol == "Bm7" and score.chords[2].confidence == 1.0
    assert score.melody[1].lyric == "Talk-"
    assert score.lyrics[0].text.startswith("Talking")
