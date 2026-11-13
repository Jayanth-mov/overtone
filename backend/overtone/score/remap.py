"""Carry the user's chord and lyric edits over to a new beat grid (docs/spec.md §4.1, ScoreOverrides).

``chord_edits`` and ``lyric_edits`` are keyed by ticks of the score they were made on.  Changing
``tempo_multiplier``, ``downbeat_shift`` or ``beats_per_bar`` renumbers every tick, so before such a
change is saved the edits are moved through time: tick -> seconds on the previous score's time map
-> tick on the new grid (both with :class:`~.timemap.TimeMap`, the builder's own mapping).

* The new grid comes from a provisional build with the new overrides and no edits, so it is exactly
  the grid the real rebuild will use.
* A chord edit lands on the nearest half beat of the new grid (as the builder snaps edits anyway).
* A lyric edit follows its melody note: notes keep their seconds as sung, so the same note is found
  in the provisional build; failing that, the note sounding at the mapped tick.
* Edits that fall outside the new score are dropped.  Without a previous score there is no time
  map to go through, and the edits are cleared.
"""

from __future__ import annotations

import math
from pathlib import Path

from ..schema import ChordEdit, LyricEdit, Score, ScoreOverrides, Song
from .builder import build_score
from .lyrics import note_at
from .timemap import TimeMap

GRID_FIELDS = ("tempo_multiplier", "downbeat_shift", "beats_per_bar")


def grid_changed(old: ScoreOverrides, new: ScoreOverrides) -> bool:
    """Whether going from ``old`` to ``new`` renumbers the score's ticks."""
    return any(getattr(old, f) != getattr(new, f) for f in GRID_FIELDS)


def _without_edits(ov: ScoreOverrides) -> ScoreOverrides:
    return ov.model_copy(update={"chord_edits": [], "lyric_edits": []})


def remap_edits(song_dir: Path, song: Song, previous: Score | None, new: ScoreOverrides) -> ScoreOverrides:
    """``new`` with its chord and lyric edits moved from ``previous``'s ticks to the ticks of the grid
    that ``new`` produces for ``song``.  ``song`` supplies everything but the overrides."""
    if not new.chord_edits and not new.lyric_edits:
        return new
    if previous is None or not previous.bars:
        return _without_edits(new)
    target = build_score(song_dir, song.model_copy(update={"overrides": _without_edits(new)}))
    old_tm = TimeMap(previous.bars, previous.ppq, previous.time_signature)
    new_tm = TimeMap(target.bars, target.ppq, target.time_signature)
    total = new_tm.total_ticks

    half = max(1, new_tm.beat_ticks // 2)
    chords: dict[int, ChordEdit] = {}
    for edit in new.chord_edits:
        t = new_tm.seconds_to_tick(old_tm.tick_to_seconds(edit.tick))
        tick = int(math.floor(t / half + 0.5)) * half
        if 0 <= tick < total:
            chords[tick] = ChordEdit(tick=tick, symbol=edit.symbol)  # two edits on one spot: the later wins

    by_sung_start = {round(n.start_s, 6): n.tick for n in target.melody}
    lyrics: dict[int, LyricEdit] = {}
    for edit in new.lyric_edits:
        tick = None
        old_idx = note_at(previous.melody, edit.note_tick)
        if old_idx is not None:
            old_note = previous.melody[old_idx]
            tick = by_sung_start.get(round(old_note.start_s, 6))
            seconds = old_tm.tick_to_seconds(old_note.tick)
        else:
            seconds = old_tm.tick_to_seconds(edit.note_tick)
        if tick is None:
            mapped = int(round(new_tm.seconds_to_tick(seconds)))
            new_idx = note_at(target.melody, mapped)
            tick = target.melody[new_idx].tick if new_idx is not None else mapped
        if 0 <= tick < total:
            lyrics[tick] = LyricEdit(note_tick=tick, text=edit.text)

    return new.model_copy(update={"chord_edits": [chords[t] for t in sorted(chords)],
                                  "lyric_edits": [lyrics[t] for t in sorted(lyrics)]})
