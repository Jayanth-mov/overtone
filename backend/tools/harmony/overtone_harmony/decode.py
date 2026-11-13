"""Chord sequence decoding shared by both models.

A model produces frame-wise scores over its chord vocabulary. Decoding runs a Viterbi pass
over *units* of time:

* without beats, a unit is one model frame (chord changes may happen at any frame);
* with ``--beats``, a unit is one beat interval, so chords can only change on beats and
  sub-beat flicker is impossible by construction.

A unit's emission score is the time integral of the frame scores over the unit (in frames),
so a beat's evidence is the sum of the log-likelihoods of the frames inside it. Staying on
the same chord is free; changing costs a penalty, which may be lower on downbeats.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np


@dataclass
class FrameScores:
    """Frame-wise model output over a chord vocabulary."""

    labels: list[str]  # normalised Harte label per vocabulary entry
    times: np.ndarray  # (T,) frame centre times, seconds, increasing
    loglik: np.ndarray  # (T, V) emission scores for decoding (model-specific scale)
    logpost: np.ndarray  # (T, V) log posteriors (each row log-sum-exps to 0)
    hop_s: float  # nominal frame spacing, seconds
    model: str
    info: dict = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.loglik.shape != self.logpost.shape or self.loglik.shape[0] != len(self.times):
            raise ValueError("inconsistent frame score shapes")
        if self.loglik.shape[1] != len(self.labels):
            raise ValueError("vocabulary size does not match the score matrix")


@dataclass
class Units:
    """Contiguous decoding units covering [0, duration]."""

    bounds: np.ndarray  # (U+1,) increasing, bounds[0] == 0, bounds[-1] == duration
    penalty: np.ndarray  # (U,) cost of changing chord at the start of each unit (index 0 unused)


@dataclass
class Segment:
    start: float
    end: float
    label: str
    confidence: float


# --------------------------------------------------------------------------- #
# Units
# --------------------------------------------------------------------------- #


def frame_edges(times: np.ndarray, hop_s: float) -> np.ndarray:
    """Edges of the span each frame represents: half-way to its neighbours (frames are centred)."""
    t = np.asarray(times, dtype=np.float64)
    if len(t) == 0:
        return np.zeros(1)
    mids = (t[1:] + t[:-1]) / 2.0
    return np.concatenate([[t[0] - hop_s / 2.0], mids, [t[-1] + hop_s / 2.0]])


def frame_units(times: np.ndarray, hop_s: float, duration: float, penalty: float) -> Units:
    edges = frame_edges(times, hop_s)
    inner = edges[(edges > 1e-9) & (edges < duration - 1e-9)]
    bounds = np.concatenate([[0.0], inner, [duration]])
    pen = np.full(len(bounds) - 1, float(penalty))
    pen[0] = 0.0
    return Units(bounds, pen)


def clean_beats(beats: list[float] | np.ndarray, duration: float) -> np.ndarray:
    b = np.asarray([x for x in beats if np.isfinite(x)], dtype=np.float64)
    b = np.unique(np.round(b, 6))
    return b[(b >= 0.0) & (b < duration)]


def beat_units(beats: list[float] | np.ndarray, downbeats: list[float] | np.ndarray, duration: float,
               beat_penalty: float, downbeat_penalty: float) -> Units | None:
    """Units of one beat each, covering the whole file.

    The beat grid is extended before the first and after the last detected beat at the median
    beat period, and gaps longer than 1.5 periods are subdivided, so long stretches without
    detected beats can still change chord about once per beat. Partial units shorter than half
    a period at either end are merged into their neighbour. Returns None with fewer than 2 beats.
    """
    b = clean_beats(beats, duration)
    if len(b) < 2:
        return None
    period = float(np.median(np.diff(b)))
    if not np.isfinite(period) or period <= 0.05:
        return None
    grid: list[float] = [float(b[0])]
    for prev, nxt in zip(b[:-1], b[1:]):
        gap = float(nxt - prev)
        n = int(round(gap / period))
        if gap > 1.5 * period and n >= 2:
            grid.extend(float(prev + gap * k / n) for k in range(1, n))
        grid.append(float(nxt))
    t = grid[0] - period
    while t > 0.5 * period:
        grid.insert(0, t)
        t -= period
    t = grid[-1] + period
    while t < duration - 0.5 * period:
        grid.append(t)
        t += period
    inner = np.asarray([g for g in grid if 1e-9 < g < duration - 1e-9])
    bounds = np.concatenate([[0.0], inner, [duration]])
    # Drop a sub-half-beat sliver at either end (the first/last unit absorbs it).
    if len(bounds) > 2 and bounds[1] - bounds[0] < 0.5 * period:
        bounds = np.delete(bounds, 1)
    if len(bounds) > 2 and bounds[-1] - bounds[-2] < 0.5 * period:
        bounds = np.delete(bounds, -2)

    db = clean_beats(downbeats, duration)
    pen = np.full(len(bounds) - 1, float(beat_penalty))
    if len(db):
        starts = bounds[:-1]
        idx = np.searchsorted(db, starts)
        near = np.full(len(starts), np.inf)
        for off in (idx - 1, idx):
            ok = (off >= 0) & (off < len(db))
            near[ok] = np.minimum(near[ok], np.abs(db[off[ok]] - starts[ok]))
        pen[near < min(0.05, 0.25 * period)] = float(downbeat_penalty)
    pen[0] = 0.0
    return Units(bounds, pen)


# --------------------------------------------------------------------------- #
# Emissions, Viterbi, segments
# --------------------------------------------------------------------------- #


def cumulative(times: np.ndarray, hop_s: float, values: np.ndarray, x: np.ndarray) -> np.ndarray:
    """Integral of piecewise-constant frame values from the first frame edge up to each time in ``x``.

    ``values`` is (T, K); the result is (len(x), K), in frames (a frame fully covered contributes
    its value once, partial overlaps proportionally). Times outside the analysed frames are clipped.
    """
    edges = frame_edges(times, hop_s)
    widths = np.diff(edges) / hop_s  # in frames (≈1)
    cum = np.vstack([np.zeros((1, values.shape[1])), np.cumsum(values * widths[:, None], axis=0)])
    x = np.clip(np.asarray(x, dtype=np.float64), edges[0], edges[-1])
    j = np.clip(np.searchsorted(edges, x, side="right") - 1, 0, len(edges) - 2)
    frac = (x - edges[j]) / np.maximum(edges[j + 1] - edges[j], 1e-12)
    return cum[j] + (cum[j + 1] - cum[j]) * frac[:, None]


def integrate(times: np.ndarray, hop_s: float, values: np.ndarray, bounds: np.ndarray) -> np.ndarray:
    """Integral of piecewise-constant frame values over each [bounds[u], bounds[u+1]], in frames.

    ``values`` is (T, K); the result is (U, K). One frame fully inside a unit contributes its
    value once; partial overlaps contribute proportionally.
    """
    return np.diff(cumulative(times, hop_s, values, bounds), axis=0)


def viterbi(emissions: np.ndarray, penalty: np.ndarray) -> np.ndarray:
    """Best state path where staying is free and switching at unit u costs ``penalty[u]``."""
    n_units, n_states = emissions.shape
    if n_units == 0:
        return np.zeros(0, dtype=np.int64)
    back = np.empty((n_units, n_states), dtype=np.int32)
    states = np.arange(n_states, dtype=np.int32)
    score = emissions[0].astype(np.float64).copy()
    back[0] = states
    for u in range(1, n_units):
        best = int(np.argmax(score))
        switch = score[best] - penalty[u]
        stay = score >= switch
        back[u] = np.where(stay, states, best)
        score = np.where(stay, score, switch) + emissions[u]
    path = np.empty(n_units, dtype=np.int64)
    path[-1] = int(np.argmax(score))
    for u in range(n_units - 1, 0, -1):
        path[u - 1] = back[u, path[u]]
    return path


def decode(scores: FrameScores, units: Units) -> list[Segment]:
    """Decode a chord sequence; returns contiguous segments covering the units, repeats merged."""
    emissions = integrate(scores.times, scores.hop_s, scores.loglik, units.bounds)
    path = viterbi(emissions, units.penalty)
    return segments_from_path(scores, units.bounds, path)


def segments_from_path(scores: FrameScores, bounds: np.ndarray, path: np.ndarray) -> list[Segment]:
    labels = [scores.labels[i] for i in path]
    # Runs of the same (normalised) label become one segment.
    runs: list[tuple[int, int, str]] = []
    for u, label in enumerate(labels):
        if runs and runs[-1][2] == label:
            runs[-1] = (runs[-1][0], u + 1, label)
        else:
            runs.append((u, u + 1, label))
    starts = np.array([bounds[a] for a, _, _ in runs])
    ends = np.array([bounds[b] for _, b, _ in runs])
    conf = segment_confidence(scores, starts, ends, [lab for _, _, lab in runs])
    return [Segment(float(s), float(e), lab, float(c)) for s, e, lab, c in zip(starts, ends, [r[2] for r in runs], conf)]


def segment_confidence(scores: FrameScores, starts: np.ndarray, ends: np.ndarray, labels: list[str]) -> np.ndarray:
    """Mean posterior probability of each segment's label over the segment.

    Vocabulary entries that normalise to the same label share their probability mass.
    Segments outside the analysed frames (e.g. trailing silence) get the probability of the
    nearest frame.
    """
    if not labels:
        return np.zeros(0)
    by_label: dict[str, list[int]] = {}
    for i, lab in enumerate(scores.labels):
        by_label.setdefault(lab, []).append(i)
    wanted = sorted(set(labels))
    col_of = {lab: k for k, lab in enumerate(wanted)}
    # Posterior of each label used (summed over its vocabulary entries), plus a column of ones
    # that counts frames. Everything is integrated in one pass over the frames (O(T + S)
    # instead of one pass per segment, which mattered for long files decoded frame by frame).
    cols = np.stack([np.exp(scores.logpost[:, by_label[lab]]).sum(axis=1) for lab in wanted], axis=1)
    vals = np.concatenate([cols, np.ones((cols.shape[0], 1))], axis=1)
    span = (cumulative(scores.times, scores.hop_s, vals, np.asarray(ends, dtype=np.float64))
            - cumulative(scores.times, scores.hop_s, vals, np.asarray(starts, dtype=np.float64)))
    idx = np.array([col_of[lab] for lab in labels])
    mass = span[np.arange(len(labels)), idx]
    frames = span[:, -1]
    out = np.zeros(len(labels))
    covered = frames > 1e-6
    out[covered] = mass[covered] / frames[covered]
    for k in np.flatnonzero(~covered):
        centre = (starts[k] + ends[k]) / 2
        out[k] = cols[int(np.argmin(np.abs(scores.times - centre))), idx[k]]
    return np.clip(out, 0.0, 1.0)


def merge_repeats(segments: list[Segment]) -> list[Segment]:
    """Merge consecutive segments with the same label (confidence weighted by duration)."""
    out: list[Segment] = []
    for seg in segments:
        if out and out[-1].label == seg.label and abs(out[-1].end - seg.start) < 1e-9:
            prev = out[-1]
            d1, d2 = prev.end - prev.start, seg.end - seg.start
            conf = (prev.confidence * d1 + seg.confidence * d2) / max(d1 + d2, 1e-12)
            out[-1] = Segment(prev.start, seg.end, prev.label, conf)
        else:
            out.append(Segment(seg.start, seg.end, seg.label, seg.confidence))
    return out
