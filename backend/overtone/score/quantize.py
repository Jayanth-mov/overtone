"""Rhythmic quantization on the beat grid (docs/spec.md §4.3).

The grid is 16th notes (120 ticks) by default. A beat switches to 8th-note
triplets (160 ticks) only where they fit *clearly* better: the onsets inside
that beat must sit on triplet positions much more closely than on 16ths, with
at least two such onsets, or one in a song where triplet feel is common.
Triplets are only considered for quarter-note beats (x/4 meters).

Beats start at multiples of ``beat_ticks`` (every bar holds whole beats), so a
position's beat is simply ``tick // beat_ticks``.
"""

from __future__ import annotations

import math
from collections.abc import Iterable

import numpy as np

from ..schema import PPQ

SIXTEENTH = PPQ // 4  # 120
TRIPLET_EIGHTH = PPQ // 3  # 160

# Triplet decision thresholds, in ticks (480 per beat).
_EDGE = 40  # onsets this close to a beat boundary do not discriminate between grids
_MAX_TRIPLET_ERR = 30  # every discriminating onset must be this close to a triplet position
_RATIO = 0.4  # summed triplet error must be below this share of the 16th error


def _round_half_up(x: float) -> int:
    return int(math.floor(x + 0.5))


class Quantizer:
    def __init__(self, beat_ticks: int, total_ticks: int):
        self.beat_ticks = beat_ticks
        self.total_ticks = total_ticks
        # A 16th is the default step; with half-note or shorter beats it is still 120.
        self.step = min(SIXTEENTH, beat_ticks)
        self.allow_triplets = beat_ticks == PPQ
        self.triplet_beats: set[int] = set()

    # -- grid choice -------------------------------------------------------- #

    def choose_triplets(self, onsets: Iterable[float]) -> set[int]:
        """Decide which beats use the 8th-triplet grid for one voice's onsets (ticks)."""
        if not self.allow_triplets:
            self.triplet_beats = set()
            return self.triplet_beats
        b = self.beat_ticks
        per_beat: dict[int, list[float]] = {}
        for t in onsets:
            j = int(math.floor(t / b))
            off = t - j * b
            if _EDGE < off < b - _EDGE:
                per_beat.setdefault(j, []).append(off)
        grid16 = np.arange(0, b + 1, SIXTEENTH, dtype=float)
        grid3 = np.arange(0, b + 1, TRIPLET_EIGHTH, dtype=float)
        candidates: dict[int, tuple[int, float]] = {}  # beat -> (n onsets, 16th error)
        for j, offs in per_beat.items():
            arr = np.asarray(offs)
            e16 = np.min(np.abs(arr[:, None] - grid16[None, :]), axis=1)
            e3 = np.min(np.abs(arr[:, None] - grid3[None, :]), axis=1)
            if e3.max() <= _MAX_TRIPLET_ERR and e3.sum() < _RATIO * e16.sum():
                candidates[j] = (len(offs), float(e16.max()))
        triplet_feel = len(candidates) >= 0.3 * max(1, len(per_beat))
        chosen = set()
        for j, (n, worst16) in candidates.items():
            if n >= 2 or (triplet_feel and worst16 >= 35):
                chosen.add(j)
        self.triplet_beats = chosen
        return chosen

    # -- snapping ------------------------------------------------------------ #

    def grid_at(self, tick: float) -> int:
        j = int(math.floor(tick / self.beat_ticks))
        return TRIPLET_EIGHTH if j in self.triplet_beats else self.step

    def snap(self, tick: float) -> int:
        """Nearest grid position (beat boundaries belong to both grids)."""
        b = self.beat_ticks
        j = int(math.floor(tick / b))
        base = j * b
        g = TRIPLET_EIGHTH if j in self.triplet_beats else self.step
        q = base + _round_half_up((tick - base) / g) * g
        return max(0, min(q, self.total_ticks))

    def next_position(self, tick: int) -> int:
        """The grid position after ``tick`` (which must be on the grid)."""
        return min(tick + self.grid_at(tick), self.total_ticks)

    def snap_end(self, start: int, end_tick: float) -> int:
        """Snap a note end; the result is at least one grid step after ``start``."""
        q = self.snap(end_tick)
        return max(q, self.next_position(start))
