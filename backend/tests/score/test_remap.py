"""Chord and lyric edits follow the music when the beat grid changes (tempo x2/x0.5, downbeat, meter)."""

from __future__ import annotations

import pytest

from overtone.schema import ScoreOverrides
from overtone.score import build_score
from overtone.score.remap import grid_changed, remap_edits

from .synth import pop_song


def test_grid_changed():
    base = ScoreOverrides()
    assert not grid_changed(base, base.model_copy(update={"key": {"tonic": "A", "mode": "minor"}}))
    assert not grid_changed(base, base.model_copy(update={"chord_edits": [{"tick": 0, "symbol": "C"}]}))
    for change in ({"tempo_multiplier": 2}, {"downbeat_shift": 1}, {"beats_per_bar": 3}):
        assert grid_changed(base, base.model_copy(update=change))


@pytest.mark.parametrize("change", [{"tempo_multiplier": 2}, {"tempo_multiplier": 0.5}, {"downbeat_shift": 1},
                                    {"beats_per_bar": 3}])
def test_edits_stay_on_the_same_music(change, song_dir):
    s = pop_song()
    s.write(song_dir)
    plain = build_score(song_dir, s.song())
    chord = plain.chords[6]  # replace a detected chord, and split another one beat in
    split = plain.chords[9]
    loud = next(n for n in plain.melody if n.lyric == "loud")
    edits = {"chord_edits": [{"tick": chord.tick, "symbol": "Bm7"}, {"tick": split.tick + 480, "symbol": "F"}],
             "lyric_edits": [{"note_tick": loud.tick, "text": "proud"}]}
    song = s.song(**edits)
    before = build_score(song_dir, song)
    new = song.overrides.model_copy(update=change)
    assert grid_changed(song.overrides, new)

    remapped = remap_edits(song_dir, song, before, new)
    assert remapped.model_dump(exclude={"chord_edits", "lyric_edits"}) == new.model_dump(
        exclude={"chord_edits", "lyric_edits"})
    after = build_score(song_dir, song.model_copy(update={"overrides": remapped}))
    assert not [w for w in after.warnings if w.startswith("Ignored")], after.warnings

    def chord_time(score, symbol):
        return [c.start_s for c in score.chords if c.symbol == symbol]

    for symbol in ("Bm7", "F"):
        assert chord_time(after, symbol) == pytest.approx(chord_time(before, symbol), abs=1e-3), symbol
    proud = [n for n in after.melody if n.lyric == "proud"]
    assert len(proud) == 1 and proud[0].start_s == loud.start_s
    if "tempo_multiplier" in change:  # every tick moves: without the remap the edits would sit on other music
        assert [e.tick for e in remapped.chord_edits] != [e.tick for e in song.overrides.chord_edits]
        stale = build_score(song_dir, song.model_copy(update={"overrides": new}))
        assert chord_time(stale, "Bm7") != chord_time(before, "Bm7")
        assert [n.start_s for n in stale.melody if n.lyric == "proud"] != [loud.start_s]


def test_without_a_previous_score_the_edits_are_cleared(song_dir):
    s = pop_song()
    s.write(song_dir)
    song = s.song(chord_edits=[{"tick": 960, "symbol": "C"}], lyric_edits=[{"note_tick": 960, "text": "x"}],
                  key={"tonic": "E", "mode": "minor"})
    new = song.overrides.model_copy(update={"tempo_multiplier": 2})
    out = remap_edits(song_dir, song, None, new)
    assert out.chord_edits == [] and out.lyric_edits == []
    assert out.tempo_multiplier == 2 and out.key == new.key


def test_edits_outside_the_new_score_are_dropped(song_dir):
    s = pop_song()
    s.write(song_dir)
    plain = build_score(song_dir, s.song())
    end = plain.bars[-1].tick + plain.bars[-1].ticks
    song = s.song(chord_edits=[{"tick": end + 4 * 480, "symbol": "C"}, {"tick": 0, "symbol": "G"}])
    before = build_score(song_dir, song)
    out = remap_edits(song_dir, song, before, song.overrides.model_copy(update={"downbeat_shift": 2}))
    assert [e.symbol for e in out.chord_edits] == ["G"]
