"""The rules the score builder guarantees (docs/spec.md §4.3), as a checker.

Used by the builder as a last line of defence and by the tests. Returns a
list of human-readable violations (empty when the score is sound).
"""

from __future__ import annotations

from ..schema import Score
from .quantize import SIXTEENTH, TRIPLET_EIGHTH
from .timemap import beat_ticks_for

MIN_DUR = min(SIXTEENTH, TRIPLET_EIGHTH)


def check_invariants(score: Score) -> list[str]:
    problems: list[str] = []
    bars = score.bars
    beat = beat_ticks_for(score.ppq, score.time_signature)
    full = score.time_signature.numerator * beat
    if not bars:
        return ["score has no bars"]
    if bars[0].tick != 0:
        problems.append("bar 0 does not start at tick 0")
    for i, b in enumerate(bars):
        if b.index != i:
            problems.append(f"bar {i} has index {b.index}")
        if len(b.beats_s) * beat != b.ticks:
            problems.append(f"bar {i}: {len(b.beats_s)} beats but {b.ticks} ticks")
        if b.pickup != (i == 0 and b.ticks < full):
            problems.append(f"bar {i}: pickup flag {b.pickup} for {b.ticks} ticks")
        if i > 0 and b.ticks != full:
            problems.append(f"bar {i} is {b.ticks} ticks, not a full bar ({full})")
        if b.beats_s and abs(b.beats_s[0] - b.start_s) > 1e-6:
            problems.append(f"bar {i}: first beat is not the bar start")
        if any(y <= x for x, y in zip(b.beats_s, b.beats_s[1:])) or (b.beats_s and b.end_s <= b.beats_s[-1]):
            problems.append(f"bar {i}: beats are not strictly increasing")
        if i + 1 < len(bars):
            nxt = bars[i + 1]
            if b.tick + b.ticks != nxt.tick:
                problems.append(f"bars {i} and {i + 1} are not contiguous in ticks")
            if abs(b.end_s - nxt.start_s) > 1e-6:
                problems.append(f"bars {i} and {i + 1} are not contiguous in seconds")
    if score.duration_s > 0 and bars[-1].end_s < score.duration_s - 1e-6:
        problems.append("bars end before the song does")
    total = bars[-1].tick + bars[-1].ticks

    def voice(name: str, notes, mono: bool) -> None:
        prev_end = -1
        prev_tick = -1
        for n in notes:
            if n.dur < MIN_DUR:
                problems.append(f"{name}: note at {n.tick} shorter than one grid step ({n.dur})")
            if n.tick < 0 or n.tick + n.dur > total:
                problems.append(f"{name}: note at {n.tick} outside the score")
            if n.tick < prev_tick:
                problems.append(f"{name}: notes not sorted at {n.tick}")
            if mono and n.tick < prev_end:
                problems.append(f"{name}: notes overlap at {n.tick}")
            prev_end = max(prev_end, n.tick + n.dur)
            prev_tick = n.tick

    voice("melody", score.melody, True)
    for part, notes in score.parts.items():
        voice(part, notes, part == "bass")
        by_pitch: dict[int, int] = {}
        for n in notes:
            if n.tick < by_pitch.get(n.midi, -1):
                problems.append(f"{part}: pitch {n.midi} overlaps itself at {n.tick}")
            by_pitch[n.midi] = n.tick + n.dur
    prev = -1
    for c in score.chords:
        if c.dur <= 0 or c.tick < prev or c.tick + c.dur > total:
            problems.append(f"chords: bad chord at {c.tick}")
        prev = c.tick + c.dur
    for sec in score.sections:
        if not (0 <= sec.start_bar < sec.end_bar <= len(bars)):
            problems.append(f"section {sec.label!r} has bad bars {sec.start_bar}..{sec.end_bar}")
    for s1, s2 in zip(score.sections, score.sections[1:]):
        if s1.end_bar != s2.start_bar:
            problems.append(f"sections {s1.label!r} and {s2.label!r} are not contiguous")
    return problems
