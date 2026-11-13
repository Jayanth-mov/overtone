"""Robustness: missing, corrupt and partial inputs never break the build or the exports."""

from __future__ import annotations

import io
import json
import wave

import mido
import pytest

from overtone.schema import Score, Song, StageState
from overtone.score import build_score, to_chordpro, to_midi
from overtone.score.invariants import check_invariants

from .synth import SNote, SynthSong, pop_song, tool
from .test_exports import check_musicxml


def song(duration=20.0, **stages) -> Song:
    s = Song(id="r", title="Robust", filename="x.wav", created_at="2026-11-12T00:00:00Z", duration_s=duration)
    for name, status in stages.items():
        s.stages[name] = StageState(status=status, error="boom" if status == "error" else None)
    return s


def all_exports_ok(score: Score) -> None:
    assert check_invariants(score) == []
    Score.model_validate(json.loads(score.model_dump_json()))  # JSON round trip through the contract
    check_musicxml(score)
    mido.MidiFile(file=io.BytesIO(to_midi(score)), charset="utf-8")
    assert to_chordpro(score).startswith("{title: ")


def put(song_dir, name, obj) -> None:
    path = song_dir / "analysis" / f"{name}.json"
    path.write_text(obj if isinstance(obj, str) else json.dumps(obj))


def test_empty_song_dir(song_dir):
    score = build_score(song_dir, song())
    assert score.bars and score.bars[-1].end_s >= 20.0
    assert score.tempo_bpm == 120.0 and score.time_signature.numerator == 4
    assert score.chords == [] and score.melody == [] and score.lyrics == [] and score.parts == {}
    assert any("No beat grid" in w for w in score.warnings)
    assert (score.key.tonic, score.key.confidence) == ("C", 0.0)
    all_exports_ok(score)


def test_nonexistent_song_dir(song_dir):
    score = build_score(song_dir / "does-not-exist", song(duration=5.0))
    assert score.bars[-1].end_s >= 5.0
    all_exports_ok(score)


def test_stage_status_warnings(song_dir):
    score = build_score(song_dir, song(rhythm="done", harmony="error", melody="running", lyrics="pending"))
    text = " ".join(score.warnings)
    assert "beats.json is missing although beat tracking finished" in text
    assert "Chord detection failed: boom" in text
    assert "Melody" not in text and "Lyrics" not in text


def test_corrupt_and_mismatched_files(song_dir):
    s = pop_song()
    s.write(song_dir)
    put(song_dir, "chords", "{not json")
    melody = json.loads((song_dir / "analysis" / "melody.json").read_text())
    melody["extra_field"] = {"x": 1}
    melody["notes"][3] = {"start": "soon", "end": 1.0, "midi": 60}  # one bad note
    melody["notes"][4]["velocity_like"] = 3  # unknown key inside an item
    put(song_dir, "melody", melody)
    key = json.loads((song_dir / "analysis" / "key.json").read_text())
    del key["tool"]
    put(song_dir, "key", key)
    score = build_score(song_dir, s.song())
    text = " ".join(score.warnings)
    assert "Could not read analysis/chords.json" in text
    assert "melody.json does not fully match the schema; dropped 1 invalid entries" in text
    assert "key.json does not fully match the schema" in text
    assert score.chords == []
    assert len(score.melody) == len(s.melody) - 1
    assert score.key.tonic == "G"
    assert score.sources["harmony"] == "unknown"
    all_exports_ok(score)


def test_unusable_file_is_ignored(song_dir):
    put(song_dir, "beats", {"beats": "nope"})
    put(song_dir, "lyrics", [1, 2, 3])
    score = build_score(song_dir, song())
    assert any("beats.json does not match the schema" in w for w in score.warnings)
    assert any("lyrics.json" in w for w in score.warnings)
    all_exports_ok(score)


def test_appledouble_files_are_ignored(song_dir):
    s = pop_song()
    s.write(song_dir)
    (song_dir / "analysis" / "._notes.piano.json").write_bytes(b"\x00\x05\x16\x07binary-junk")
    (song_dir / "analysis" / "._beats.json").write_bytes(b"\x00\x05\x16\x07")
    score = build_score(song_dir, s.song())
    assert set(score.parts) == {"piano", "bass"}
    assert not any("._" in w for w in score.warnings)


def test_nan_and_garbage_values(song_dir):
    put(song_dir, "beats", {"tool": tool("rhythm"), "beats": [0.5, 1.0, float("nan"), 1.5, 2.0, 2.5, 3.0, 3.5, 4.0],
                            "downbeats": [0.5, float("inf"), 2.5]})
    put(song_dir, "chords", {"tool": tool("harmony"), "chords": [
        {"start": 0.5, "end": 2.5, "label": "C:maj", "confidence": float("nan")},
        {"start": 3.0, "end": 2.0, "label": "G:maj", "confidence": 0.9},
        {"start": 2.5, "end": 4.5, "label": "F:maj", "confidence": 0.9}]})
    notes = [{"start": 0.5, "end": 0.9, "midi": 60, "pitch": float("nan"), "confidence": 0.9},
             {"start": 1.0, "end": float("inf"), "midi": 62, "pitch": 62, "confidence": 0.9}]
    put(song_dir, "melody", {"tool": tool("vocals"), "f0": {"hop_s": 0, "t0_s": 0, "hz": [1.0], "confidence": []},
                             "notes": notes})
    score = build_score(song_dir, song(duration=5.0))
    assert [c.symbol for c in score.chords] == ["C", "F"]
    assert [n.midi for n in score.melody] == [60]
    all_exports_ok(score)


def test_unknown_duration_uses_audio_header(song_dir):
    with wave.open(str(song_dir / "audio.wav"), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(8000)
        w.writeframes(b"\x00\x00" * 8000 * 3)
    score = build_score(song_dir, song(duration=0.0))
    assert score.duration_s == pytest.approx(3.0)
    assert score.bars[-1].end_s >= 3.0


def test_unknown_duration_uses_last_event(song_dir):
    put(song_dir, "beats", {"tool": tool("rhythm"), "beats": [i * 0.5 for i in range(9)], "downbeats": [0.0, 2.0]})
    put(song_dir, "melody", {"tool": tool("vocals"), "f0": {"hop_s": 0.01, "t0_s": 0, "hz": [], "confidence": []},
                             "notes": [{"start": 6.0, "end": 7.25, "midi": 64, "pitch": 64, "confidence": 0.9}]})
    score = build_score(song_dir, song(duration=0.0))
    assert score.duration_s == 7.25
    assert score.melody[0].tick == 12 * 480


def test_empty_melody_and_lyrics_without_melody(song_dir):
    s = pop_song()
    s.write(song_dir)
    put(song_dir, "melody", {"tool": tool("vocals"), "f0": {"hop_s": 0.01, "t0_s": 0, "hz": [], "confidence": []},
                             "notes": []})
    score = build_score(song_dir, s.song())
    assert score.melody == []
    assert len(score.lyrics) > 5  # lines still come from the transcription
    assert all(w.tick % 120 == 0 for ln in score.lyrics for w in ln.words)
    assert any("Only 0 vocal notes" in w for w in score.warnings)
    all_exports_ok(score)


def test_only_beats(song_dir):
    s = pop_song()
    s.write(song_dir, skip=("chords", "key", "melody", "lyrics", "sections", "notes"))
    score = build_score(song_dir, s.song())
    assert score.bars[0].pickup and score.tempo_bpm == 100.0
    assert score.sections == [] and score.chords == []
    all_exports_ok(score)


def test_pathological_beats(song_dir):
    import random
    rng = random.Random(7)
    t, beats = 0.0, []
    for _ in range(200):  # wildly irregular "beats"
        t += rng.choice([0.05, 0.2, 0.5, 0.5, 0.5, 1.4, 3.0])
        beats.append(t)
    put(song_dir, "beats", {"tool": tool("rhythm"), "beats": beats, "downbeats": beats[::3]})
    score = build_score(song_dir, song(duration=t + 1))
    assert score.bars[-1].end_s >= score.duration_s - 1e-6
    all_exports_ok(score)


def test_long_song_performance(song_dir):
    import time
    s = SynthSong(bpm=128, n_bars=120, jitter_s=0.02, title="Long")  # ~4 minutes
    s.melody = [SNote(b * 0.5, 0.5, 60 + (b % 12)) for b in range(0, 120 * 4 * 2, 1)]
    s.chords = [(k * 4, "C:maj" if k % 2 else "A:min7") for k in range(120)]
    s.words = [(f"la{i}", [i]) for i in range(len(s.melody))]
    s.words = [w if i % 9 else None for i, w in enumerate(s.words)]
    s.words = [w for w in s.words if w is not None] + [None]
    s.parts = {"piano": [(b, 1, 48 + b % 24, 70) for b in range(480) for _ in range(3)]}
    s.write(song_dir)
    t0 = time.perf_counter()
    score = build_score(song_dir, s.song())
    elapsed = time.perf_counter() - t0
    assert elapsed < 10.0, elapsed
    assert len(score.melody) == len(s.melody)
    all_exports_ok(score)


def test_notes_stage_status_warnings(song_dir):
    score = build_score(song_dir, song(notes="error"))
    assert any("Instrument transcription failed: boom; instrument parts missing." == w for w in score.warnings)
    score = build_score(song_dir, song(notes="done"))
    assert any("instrument transcription finished" in w for w in score.warnings)
    assert not any("Instrument" in w for w in build_score(song_dir, song(notes="running")).warnings)


def test_chord_segment_at_the_top_of_the_file_is_not_an_onset(song_dir):
    # Real case (is_it_right): the chord tool labels the frames before the first beat with
    # the first chord, so a chord "starts" at 0.0 s. That is not music before the beat.
    beats = [0.24 + 0.45 * i for i in range(40)]
    put(song_dir, "beats", {"tool": tool("rhythm"), "beats": beats, "downbeats": beats[::4]})
    put(song_dir, "chords", {"tool": tool("harmony"), "chords": [
        {"start": 0.0, "end": 7.44, "label": "Ab:min", "confidence": 0.8},
        {"start": 7.44, "end": 18.0, "label": "C#:maj", "confidence": 0.8}]})
    score = build_score(song_dir, song(duration=18.0))
    assert not score.bars[0].pickup and score.bars[0].start_s == pytest.approx(0.24)
    assert score.chords[0].tick == 0 and score.chords[0].symbol in ("G#m", "Abm")
    # A chord that begins after a no-chord stretch is evidence: the grid reaches back to it.
    put(song_dir, "beats", {"tool": tool("rhythm"), "beats": beats[4:], "downbeats": beats[4::4]})
    put(song_dir, "chords", {"tool": tool("harmony"), "chords": [
        {"start": 0.0, "end": 0.24, "label": "N", "confidence": 0.8},
        {"start": 0.24, "end": 7.44, "label": "Ab:min", "confidence": 0.8},
        {"start": 7.44, "end": 18.0, "label": "C#:maj", "confidence": 0.8}]})
    score = build_score(song_dir, song(duration=18.0))
    assert score.bars[0].start_s == pytest.approx(0.24)
    all_exports_ok(score)
