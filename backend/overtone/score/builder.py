"""Score builder: raw tool outputs -> the smart lead sheet (docs/spec.md §4.3, §6).

``build_score`` never raises on bad or missing analysis files: whatever is
available is used (the score is rebuilt after every pipeline stage, so it fills
in progressively) and anything shaky is reported in ``Score.warnings``.
"""

from __future__ import annotations

import math
from pathlib import Path

from ..schema import PPQ, Score, Song
from .chords import RawChord, build_chords, parse_chord_spans
from .grid import build_grid
from .inputs import Inputs, load_inputs, song_duration, tool_sources
from .invariants import check_invariants
from .keys import ChordSample, estimate_key
from .lyrics import build_lyrics, extract_words
from .melody import CONFIDENCE_FLOOR, MAX_MIDI, MIN_MIDI, build_melody
from .parts import MONOPHONIC_PARTS, build_part
from .quantize import Quantizer
from .sections import build_sections, snap_sections
from .timemap import TimeMap

PART_ORDER = ("piano", "guitar", "bass", "other")
FILE_START_S = 0.05  # a chord segment starting this close to 0 s only marks where the chord tool's output begins


def first_music_onset(inp: Inputs, raw_chords: list[RawChord]) -> float | None:
    """Earliest clearly musical event: a confident melody note, a part note or a
    sustained confident chord. Used to recover music before the first beat.

    Chord recognisers label the whole file, so a chord segment that starts at the
    very top of the file (the pre-beat frames merged into the first chord) says
    nothing about when the music starts; only a chord that begins after something
    else (silence, "N") is evidence."""
    onsets: list[float] = []
    if inp.melody is not None:
        onsets += [n.start for n in inp.melody.notes
                   if n.confidence >= CONFIDENCE_FLOOR and n.end - n.start >= 0.05 and MIN_MIDI <= n.midi <= MAX_MIDI]
    for nf in inp.notes.values():
        onsets += [n.start for n in nf.notes if n.end - n.start >= 0.05 and n.velocity >= 20]
    onsets += [c.start for c in raw_chords if c.spec is not None and c.end - c.start >= 1.0 and c.confidence >= 0.4
               and c.start > FILE_START_S]
    finite = [t for t in onsets if math.isfinite(t)]
    return min(finite) if finite else None


def build_score(song_dir: Path, song: Song) -> Score:
    song_dir = Path(song_dir)
    inp = load_inputs(song_dir, song)
    warnings: list[str] = list(inp.warnings)
    ov = song.overrides
    duration = song_duration(song_dir, song, inp)

    raw_chords, chord_warnings = parse_chord_spans(inp.chords)

    # 1. Grid
    grid = build_grid(
        inp.beats.beats if inp.beats else None,
        inp.beats.downbeats if inp.beats else None,
        duration,
        tempo_multiplier=ov.tempo_multiplier,
        beats_per_bar=ov.beats_per_bar,
        downbeat_shift=ov.downbeat_shift,
        first_onset_s=first_music_onset(inp, raw_chords),
    )
    warnings += grid.warnings
    ts = grid.time_signature
    tm = TimeMap(grid.bars, PPQ, ts)

    # 2. Key (from key.json + chord and melody evidence + override)
    warnings += chord_warnings
    melody_evidence = []
    if inp.melody is not None:
        melody_evidence = [(n.midi, n.end - n.start, n.confidence) for n in inp.melody.notes
                           if math.isfinite(n.start) and math.isfinite(n.end) and n.end > n.start
                           and n.confidence >= CONFIDENCE_FLOOR and MIN_MIDI <= n.midi <= MAX_MIDI]
    key_res = estimate_key(
        inp.key,
        [ChordSample(c.spec, c.end - c.start, c.start) for c in raw_chords],
        melody_evidence,
        (ov.key.tonic, ov.key.mode) if ov.key else None,
    )
    warnings += key_res.warnings

    # 3. Chords
    bar_ticks = ts.numerator * grid.beat_ticks
    chords, w = build_chords(raw_chords, tm, key_res.key, bar_ticks, ov.chord_edits)
    warnings += w

    # 4. Melody
    words = extract_words(inp.lyrics)
    quant = Quantizer(grid.beat_ticks, tm.total_ticks)
    melody, w, _ = build_melody(inp.melody, tm, quant, key_res.key, [x.start for x in words], duration)
    warnings += w

    # 5. Lyrics (lines never cross a section boundary)
    snapped = snap_sections(inp.sections, grid.bars)
    section_starts = [grid.bars[s.start_bar].start_s for s in snapped]
    lyr = build_lyrics(inp.lyrics, melody, tm, quant, section_starts, ov.lyric_edits)
    warnings += lyr.warnings

    # 6. Parts
    parts = {}
    for name in sorted(inp.notes, key=lambda p: (PART_ORDER.index(p) if p in PART_ORDER else 99, p)):
        notes, _ = build_part(inp.notes[name], tm, grid.beat_ticks, name in MONOPHONIC_PARTS)
        parts[name] = notes

    # 7. Sections
    word_ticks = [(wd.tick, wd.text) for line in lyr.lines for wd in line.words]
    sections = build_sections(snapped, grid.bars, chords, melody, word_ticks, grid.beat_ticks,
                              have_lyrics=bool(word_ticks))

    score = Score(
        song_id=song.id,
        title=song.title,
        duration_s=round(duration, 6),
        time_signature=ts,
        tempo_bpm=grid.tempo_bpm,
        key=key_res.score_key,
        bars=grid.bars,
        sections=sections,
        chords=chords,
        melody=melody,
        lyrics=lyr.lines,
        parts=parts,
        sources=tool_sources(inp),
        warnings=[],
    )
    # 8. Warnings (deduplicated, in pipeline order). Invariant violations would be
    # builder bugs; surface them instead of failing the whole song.
    problems = check_invariants(score)
    if problems:
        warnings.append("Internal score check failed: " + "; ".join(problems[:3]))
    score.warnings = list(dict.fromkeys(warnings))
    return score
