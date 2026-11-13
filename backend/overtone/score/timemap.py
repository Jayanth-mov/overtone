"""Seconds <-> ticks from a score's bar list (its tempo map).

This is a line-by-line port of ``frontend/src/score/timemap.ts`` so the backend
quantizes with exactly the mapping the UI and practice mode use:

* one anchor per beat (``bar.tick + i * beat_ticks`` -> ``bar.beats_s[i]``), plus
  the end of the last bar (``tick + ticks`` -> ``end_s``);
* anchors are kept only while strictly increasing in both ticks and seconds;
* mapping is linear between consecutive anchors and extrapolated with the
  nearest segment's tempo before the first and after the last anchor;
* with fewer than two anchors it falls back to 120 BPM from the first anchor.
"""

from __future__ import annotations

import math
from collections.abc import Sequence

import numpy as np

from ..schema import PPQ, Bar, TimeSignature


def beat_ticks_for(ppq: int, ts: TimeSignature) -> int:
    # JavaScript Math.round rounds halves up; mirror it exactly.
    return int(math.floor(ppq * 4 / ts.denominator + 0.5))


class TimeMap:
    def __init__(self, bars: Sequence[Bar], ppq: int = PPQ, time_signature: TimeSignature | None = None):
        ts = time_signature or TimeSignature()
        self.ppq = ppq
        self.beat_ticks = beat_ticks_for(ppq, ts)
        anchors: list[tuple[float, float]] = []
        for bar in bars:
            for i, s in enumerate(bar.beats_s):
                anchors.append((bar.tick + i * self.beat_ticks, s))
        if bars:
            last = bars[-1]
            anchors.append((last.tick + last.ticks, last.end_s))
        clean: list[tuple[float, float]] = []
        for tick, sec in anchors:
            if not clean or (tick > clean[-1][0] and sec > clean[-1][1]):
                clean.append((tick, sec))
        self._ticks = np.array([a[0] for a in clean], dtype=float)
        self._secs = np.array([a[1] for a in clean], dtype=float)
        self.total_ticks = (bars[-1].tick + bars[-1].ticks) if bars else 0
        self._fallback_spt = 0.5 / ppq  # seconds per tick at 120 BPM

    @property
    def anchors(self) -> list[tuple[float, float]]:
        return list(zip(self._ticks.tolist(), self._secs.tolist()))

    def _segment(self, xs: np.ndarray, value: np.ndarray) -> np.ndarray:
        # Largest i with xs[i] <= value, clamped to [0, n-2].
        idx = np.searchsorted(xs, value, side="right") - 1
        return np.clip(idx, 0, len(xs) - 2)

    def ticks_to_seconds(self, ticks: np.ndarray | Sequence[float]) -> np.ndarray:
        t = np.asarray(ticks, dtype=float)
        if len(self._ticks) < 2:
            origin = self._secs[0] if len(self._secs) else 0.0
            origin_tick = self._ticks[0] if len(self._ticks) else 0.0
            return origin + (t - origin_tick) * self._fallback_spt
        i = self._segment(self._ticks, t)
        a_t, b_t = self._ticks[i], self._ticks[i + 1]
        a_s, b_s = self._secs[i], self._secs[i + 1]
        return a_s + (t - a_t) * (b_s - a_s) / (b_t - a_t)

    def seconds_to_ticks(self, seconds: np.ndarray | Sequence[float]) -> np.ndarray:
        s = np.asarray(seconds, dtype=float)
        if len(self._ticks) < 2:
            origin = self._secs[0] if len(self._secs) else 0.0
            origin_tick = self._ticks[0] if len(self._ticks) else 0.0
            return origin_tick + (s - origin) / self._fallback_spt
        i = self._segment(self._secs, s)
        a_t, b_t = self._ticks[i], self._ticks[i + 1]
        a_s, b_s = self._secs[i], self._secs[i + 1]
        return a_t + (s - a_s) * (b_t - a_t) / (b_s - a_s)

    def tick_to_seconds(self, tick: float) -> float:
        return float(self.ticks_to_seconds(np.array([tick]))[0])

    def seconds_to_tick(self, seconds: float) -> float:
        return float(self.seconds_to_ticks(np.array([seconds]))[0])

    def seconds_per_tick(self, seconds: float) -> float:
        """Local tempo (seconds per tick) around ``seconds``."""
        if len(self._ticks) < 2:
            return self._fallback_spt
        i = int(self._segment(self._secs, np.array([seconds]))[0])
        return float((self._secs[i + 1] - self._secs[i]) / (self._ticks[i + 1] - self._ticks[i]))
