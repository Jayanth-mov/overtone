"""Chords: chords.json -> ChordEvent list (docs/spec.md §6 step 3).

1. Parse Harte labels (display symbols are accepted too); unreadable labels
   become "no chord" with a warning.
2. In beat units (via the tempo map): merge repeats, fill small gaps, and
   remove sub-half-beat blips, splitting their time between the neighbours.
3. Snap boundaries to beats; to a half-beat only when the change is clearly
   off the beat (within ``HALF_BEAT_WINDOW`` of the "and").
4. Drop chords shorter than a beat after snapping (the previous chord rings on),
   and merge repeats again.
5. "No chord": leading/trailing spans are dropped; inside the song, a span
   shorter than a bar is treated as the previous chord ringing on, a longer
   one becomes an "N.C." event.
6. Spell for the key, compute the simple (triad) form, apply user chord edits.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from ..schema import ChordEdit, ChordEvent, ChordsFile
from .theory import ChordParseError, ChordSpec, Key, parse_chord, spell_chord
from .timemap import TimeMap

RAW_BLIP_BEATS = 0.5  # raw detections shorter than this are noise
MIN_CHORD_BEATS = 1.0  # after snapping, chords shorter than this are dropped
HALF_BEAT_WINDOW = 0.15  # snap to the "and" only within this distance (in beats)
GAP_FILL_BEATS = 1.0  # gaps shorter than this between detections are closed


@dataclass
class RawChord:
    start: float  # seconds
    end: float
    spec: ChordSpec | None
    confidence: float
    label: str


@dataclass
class _Seg:
    start: float  # beats (float) or ticks (int) depending on the stage
    end: float
    spec: ChordSpec | None
    conf_mass: float  # sum(confidence * seconds) of the detections merged in
    dur_mass: float  # sum(seconds)

    def same(self, other: _Seg) -> bool:
        if self.spec is None or other.spec is None:
            return self.spec is None and other.spec is None
        return self.spec.same_chord(other.spec)

    def absorb(self, other: _Seg) -> None:
        self.conf_mass += other.conf_mass
        self.dur_mass += other.dur_mass


def parse_chord_spans(chords_file: ChordsFile | None) -> tuple[list[RawChord], list[str]]:
    if chords_file is None:
        return [], []
    out: list[RawChord] = []
    bad: list[str] = []
    for span in chords_file.chords:
        if not (math.isfinite(span.start) and math.isfinite(span.end)) or span.end <= span.start:
            continue
        try:
            spec = parse_chord(span.label)
        except ChordParseError:
            bad.append(span.label)
            spec = None
        conf = span.confidence if math.isfinite(span.confidence) else 0.0
        out.append(RawChord(span.start, span.end, spec, min(max(conf, 0.0), 1.0), span.label))
    out.sort(key=lambda c: (c.start, c.end))
    # Overlapping detections: the later one wins from its start.
    clipped: list[RawChord] = []
    for c in out:
        if clipped and c.start < clipped[-1].end:
            clipped[-1].end = c.start
            if clipped[-1].end <= clipped[-1].start:
                clipped.pop()
        clipped.append(c)
    warnings = []
    if bad:
        examples = ", ".join(repr(b) for b in sorted(set(bad))[:3])
        warnings.append(f"{len(bad)} chord labels could not be read and were treated as no chord (e.g. {examples}).")
    return clipped, warnings


def _merge_same(segs: list[_Seg]) -> list[_Seg]:
    out: list[_Seg] = []
    for s in segs:
        if out and out[-1].same(s) and s.start - out[-1].end < 1e-9:
            out[-1].end = s.end
            out[-1].absorb(s)
        else:
            out.append(s)
    return out


def _remove_short(segs: list[_Seg], min_len: float, split_midpoint: bool) -> list[_Seg]:
    """Remove segments shorter than ``min_len``, shortest first, giving their time
    to the neighbours (split at the midpoint, or all to the previous chord)."""
    segs = [_Seg(s.start, s.end, s.spec, s.conf_mass, s.dur_mass) for s in segs]
    while True:
        segs = _merge_same(segs)
        short = [(s.end - s.start, i) for i, s in enumerate(segs) if s.end - s.start < min_len - 1e-9]
        if not short or len(segs) == 1:
            return segs
        _, i = min(short)
        s = segs[i]
        prev = segs[i - 1] if i > 0 and abs(segs[i - 1].end - s.start) < 1e-9 else None
        nxt = segs[i + 1] if i + 1 < len(segs) and abs(segs[i + 1].start - s.end) < 1e-9 else None
        if prev is not None and nxt is not None:
            if prev.same(nxt) or not split_midpoint:
                prev.end = s.end
            else:
                mid = (s.start + s.end) / 2
                prev.end = mid
                nxt.start = mid
        elif prev is not None:
            prev.end = s.end
        elif nxt is not None:
            nxt.start = s.start
        del segs[i]


def snap_boundary(beats: float) -> float:
    base = math.floor(beats)
    if abs((beats - base) - 0.5) <= HALF_BEAT_WINDOW:
        return base + 0.5
    return float(math.floor(beats + 0.5))


def build_chords(raw: list[RawChord], tm: TimeMap, key: Key, bar_ticks: int,
                 edits: list[ChordEdit] | None = None) -> tuple[list[ChordEvent], list[str]]:
    warnings: list[str] = []
    beat = tm.beat_ticks
    total = tm.total_ticks
    segs: list[_Seg] = []
    if raw:
        starts = tm.seconds_to_ticks([c.start for c in raw]) / beat
        ends = tm.seconds_to_ticks([c.end for c in raw]) / beat
        for c, sb, eb in zip(raw, starts, ends):
            if eb <= sb:
                continue
            dur = c.end - c.start
            segs.append(_Seg(float(sb), float(eb), c.spec, c.confidence * dur, dur))

    # Close small gaps between detections; mark larger ones as "no chord".
    filled: list[_Seg] = []
    for s in segs:
        if filled:
            gap = s.start - filled[-1].end
            if 0 < gap < GAP_FILL_BEATS:
                filled[-1].end = s.start
            elif gap >= GAP_FILL_BEATS:
                filled.append(_Seg(filled[-1].end, s.start, None, 0.0, 0.0))
        filled.append(s)
    segs = _remove_short(filled, RAW_BLIP_BEATS, split_midpoint=True)

    # Snap boundaries (beats, or the "and" when clearly off-beat).
    snapped: list[_Seg] = []
    for i, s in enumerate(segs):
        start = snap_boundary(s.start)
        end = snap_boundary(s.end) if i + 1 == len(segs) or abs(segs[i + 1].start - s.end) > 1e-9 \
            else snap_boundary(segs[i + 1].start)
        if end > start:
            snapped.append(_Seg(start, end, s.spec, s.conf_mass, s.dur_mass))
    segs = _remove_short(snapped, MIN_CHORD_BEATS, split_midpoint=False)

    # No-chord handling.
    while segs and segs[0].spec is None:
        segs.pop(0)
    while segs and segs[-1].spec is None:
        segs.pop()
    bar_beats = bar_ticks / beat
    kept: list[_Seg] = []
    for s in segs:
        if s.spec is None and s.end - s.start < bar_beats - 1e-9 and kept:
            kept[-1].end = s.end  # a short break: the previous chord rings on
            continue
        kept.append(s)
    segs = _merge_same(kept)

    events: list[ChordEvent] = []
    for s in segs:
        tick = max(0, int(round(s.start * beat)))
        end = min(total, int(round(s.end * beat))) if total else int(round(s.end * beat))
        if end <= tick:
            continue
        spelled = spell_chord(s.spec, key)
        conf = s.conf_mass / s.dur_mass if s.dur_mass > 0 else 0.0
        events.append(_event(tm, tick, end, spelled, conf))

    if edits:
        events, edit_warnings = apply_chord_edits(events, edits, tm, key)
        warnings.extend(edit_warnings)

    real = [e for e in events if e.root is not None]
    if real:
        total_dur = sum(e.dur for e in real)
        mean_conf = sum(e.confidence * e.dur for e in real) / max(total_dur, 1)
        if mean_conf < 0.5:
            warnings.append(f"Chord recognition confidence is low ({mean_conf:.0%}); "
                            "the simple chord view may read better.")
    return events, warnings


def _event(tm: TimeMap, tick: int, end: int, spelled, confidence: float) -> ChordEvent:
    return ChordEvent(
        tick=tick, dur=end - tick,
        start_s=round(tm.tick_to_seconds(tick), 6), end_s=round(tm.tick_to_seconds(end), 6),
        symbol=spelled.symbol, root=spelled.root, quality=spelled.quality, bass=spelled.bass,
        simple=spelled.simple, confidence=round(min(max(confidence, 0.0), 1.0), 3),
    )


def apply_chord_edits(events: list[ChordEvent], edits: list[ChordEdit], tm: TimeMap,
                      key: Key) -> tuple[list[ChordEvent], list[str]]:
    """Replace the chord starting at each edit's tick (splitting a chord, or filling
    a gap up to the next chord, when no chord starts exactly there).

    Edit ticks snap to the nearest half beat first, like detected chords, so an
    edit placed from a click position can never make an off-grid chord (or a
    sliver of the chord it splits)."""
    warnings: list[str] = []
    total = tm.total_ticks
    half = max(1, tm.beat_ticks // 2)
    events = list(events)
    for edit in sorted(edits, key=lambda e: e.tick):
        tick = int(math.floor(edit.tick / half + 0.5)) * half
        if not (0 <= tick < total):
            warnings.append(f"Ignored chord edit at tick {edit.tick} (outside the song).")
            continue
        try:
            spec = parse_chord(edit.symbol)
        except ChordParseError:
            warnings.append(f"Ignored chord edit {edit.symbol!r} (not a chord symbol).")
            continue
        spelled = spell_chord(spec, key)
        idx = next((i for i, e in enumerate(events) if e.tick == tick), None)
        if idx is not None:
            old = events[idx]
            events[idx] = _event(tm, old.tick, old.tick + old.dur, spelled, 1.0)
            continue
        idx = next((i for i, e in enumerate(events) if e.tick < tick < e.tick + e.dur), None)
        if idx is not None:
            old = events[idx]
            end = old.tick + old.dur
            events[idx] = old.model_copy(update={
                "dur": tick - old.tick, "end_s": round(tm.tick_to_seconds(tick), 6)})
            events.insert(idx + 1, _event(tm, tick, end, spelled, 1.0))
            continue
        nxt = next((e.tick for e in events if e.tick > tick), total)
        events.append(_event(tm, tick, nxt, spelled, 1.0))
        events.sort(key=lambda e: e.tick)
    return events, warnings
