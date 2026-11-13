"""Parts: notes.<part>.json -> quantized PartNote lists (docs/spec.md §6 step 6).

Notes are quantized like the melody (16ths, 8th-triplets where clearly better,
chosen per part). Polyphony is kept, but a pitch never overlaps itself. The
bass is reduced to one note at a time: of notes starting together the lowest
wins unless it is a much quieter ghost (typically an octave error the other
way round), and each note is cut at the next onset.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from ..schema import NotesFile, PartNote
from .quantize import Quantizer
from .timemap import TimeMap

MONOPHONIC_PARTS = {"bass"}
MIN_NOTE_SIXTEENTHS = 0.5
MIN_NOTE_S = 0.03
GHOST_RATIO = 0.4  # a lowest note quieter than this share of the loudest is a ghost


@dataclass
class PartStats:
    raw: int = 0
    kept: int = 0
    too_short: int = 0


def build_part(notes_file: NotesFile, tm: TimeMap, beat_ticks: int,
               monophonic: bool) -> tuple[list[PartNote], PartStats]:
    stats = PartStats()
    raw = []
    for n in notes_file.notes:
        if not (math.isfinite(n.start) and math.isfinite(n.end)) or n.end <= n.start or not 0 <= n.midi <= 127:
            continue
        stats.raw += 1
        sixteenth_s = tm.seconds_per_tick(n.start) * tm.ppq / 4
        if n.end - n.start < max(MIN_NOTE_S, MIN_NOTE_SIXTEENTHS * sixteenth_s):
            stats.too_short += 1
            continue
        raw.append(n)
    if not raw:
        return [], stats
    quant = Quantizer(beat_ticks, tm.total_ticks)
    on_t = tm.seconds_to_ticks([n.start for n in raw])
    off_t = tm.seconds_to_ticks([n.end for n in raw])
    quant.choose_triplets(on_t.tolist())
    total = tm.total_ticks
    notes: list[list] = []  # [tick, end, midi, velocity, start_s, end_s]
    for n, a, b in zip(raw, on_t, off_t):
        tick = quant.snap(float(a))
        if tick >= total:
            continue
        end = min(quant.snap_end(tick, float(b)), total)
        if end <= tick:
            continue
        notes.append([tick, end, int(n.midi), int(min(max(n.velocity, 1), 127)), n.start, n.end])
    notes.sort(key=lambda x: (x[0], x[2], -x[3]))

    if monophonic:
        notes = _monophonic(notes)
    else:
        notes = _no_self_overlap(notes)

    out = [PartNote(tick=t, dur=e - t, midi=m, velocity=v, start_s=round(s, 6), end_s=round(es, 6))
           for t, e, m, v, s, es in notes if e > t]
    stats.kept = len(out)
    return out, stats


def _no_self_overlap(notes: list[list]) -> list[list]:
    """Merge duplicates and cut a note where the same pitch starts again."""
    out: list[list] = []
    last_by_pitch: dict[int, list] = {}
    for n in notes:
        prev = last_by_pitch.get(n[2])
        if prev is not None and prev[0] == n[0]:  # duplicate onset: keep the longer, louder one
            prev[1] = max(prev[1], n[1])
            prev[3] = max(prev[3], n[3])
            continue
        if prev is not None and prev[1] > n[0]:
            prev[1] = n[0]
        out.append(n)
        last_by_pitch[n[2]] = n
    return out


def _monophonic(notes: list[list]) -> list[list]:
    groups: dict[int, list[list]] = {}
    for n in notes:
        groups.setdefault(n[0], []).append(n)
    chosen: list[list] = []
    for tick in sorted(groups):
        group = groups[tick]
        loudest = max(g[3] for g in group)
        candidates = [g for g in group if g[3] >= GHOST_RATIO * loudest]
        chosen.append(min(candidates, key=lambda g: (g[2], -g[3])))
    for i in range(len(chosen) - 1):
        if chosen[i][1] > chosen[i + 1][0]:
            chosen[i][1] = chosen[i + 1][0]
    return chosen


def part_name(notes_file: NotesFile, file_part: str) -> str:
    name = (notes_file.part or file_part).strip().lower()
    return name or file_part
