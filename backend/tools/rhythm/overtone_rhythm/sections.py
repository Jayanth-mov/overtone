"""Song sections: Laplacian structural decomposition (McFee & Ellis, ISMIR 2014) on the beat
grid, read out per bar with a musical prior.

Input: mono audio and the beat grid from ``beats.json``. Output: contiguous sections covering
``[0, duration]`` that start on bar lines, labelled with letters so that repeated material shares
a letter (A, B, A, C ...). The score builder turns letters into names (Verse, Chorus ...).

Algorithm
---------
1. **Units and features.** The song is cut at every beat. Each unit gets the mean of its
   constant-Q chroma (harmony) and 13 MFCCs (timbre), see :mod:`.dsp`. Silent lead-in and tail
   units are left out of the graph and take the embedding of the nearest audible unit.
2. **Repetition graph** (paper eq. 1-2). Units are described by chroma and MFCC with one step of
   time-delay embedding and linked to their mutual k nearest neighbours
   (k = 1 + ceil(2 log2 n), never within 3 beats of each other). A majority vote along each
   diagonal (window: about two bars) keeps only links that belong to a repeated *sequence*;
   links are weighted by a Gaussian kernel (bandwidth: mean squared distance to the k-th
   neighbour).
3. **Sequence graph** (eq. 3, 9): consecutive units linked by a Gaussian MFCC affinity.
4. **Spectral embedding** (eq. 7, 10): A = mu R + (1 - mu) S, mu balancing the two kinds of
   links; the bottom eigenvectors of the normalised Laplacian, median-filtered over time.
   For m = 2..M, the first m eigenvectors (row-normalised, Algorithm 1) are averaged per bar:
   bars of the same section type sit together at every level m.
5. **Structure-feature novelty** (Serra et al. 2014): rows of the time-lag recurrence matrix
   change where a section ends, including between two back-to-back copies of one section.
6. **Boundaries per bar** by dynamic programming (instead of the paper's k-means plus
   max-entropy level selection, which proved unstable on short songs and over-segmented long
   ones): bar-aligned sections minimising, per section, its spread in the spectral embedding
   (averaged over all levels m, so no single level has to be picked), minus the novelty at its
   start, plus a length prior: 8 and 16 bars are the most likely, then multiples of 4; very
   short sections are cheap only at the start and the end (intros, outros, pickups). Bar lines
   are the detected downbeats; where the model reported none, they are counted on from the
   neighbouring downbeats at the prevailing meter.
7. **Back-to-back repeats.** A section of 16 or more bars whose halves (or thirds, quarters) are
   linked bar for bar in the repetition graph is split into those copies (verse, verse).
8. **Labels.** Sections whose beats are linked to the aligned beats of another section in the
   repetition graph (at least 40 % of them, best of three one-bar alignments) are the same
   material and share a letter; letters are assigned in order of first appearance.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
import scipy.linalg
import scipy.ndimage

from . import dsp
from .protocol import Reporter

SR = 22050
HOP = 512  # feature hop: 23 ms
MIN_UNITS = 16  # fewer beats than this: one section
MAX_UNITS = 2400  # longer beat lists are thinned (memory and time are O(n^2) / O(n^3) in units)
MIN_BARS = 4  # fewer bars than this: one section
MAX_LEVELS = 8  # spectral levels m = 2..MAX_LEVELS
EXCLUDE_BEATS = 3  # no recurrence links within this many beats (paper)
EVEC_SMOOTH = 9  # median filter over eigenvectors, in beats (librosa reference example)
SILENCE_DB = 45.0  # head/tail units this far below the song's loud level are silence
ABSOLUTE_SILENCE_DB = -80.0  # ... and anything below this level (dBFS) is silence
MAX_SECTION_BARS = 64
EVIDENCE_WEIGHT = 1.0  # cost per bar of embedding spread (0..1 per bar per level)
SECTION_COST = 1.0  # fixed cost per section (granularity)
NOVELTY_WEIGHT = 2.0  # bonus for starting a section where the repetition structure changes
NOVELTY_CONTEXT_BARS = 16  # novelty is judged relative to its neighbourhood (± this many bars)
NOVELTY_FLOOR = 0.25  # ... but never relative to less than this (of the song's strongest)
REPEAT_MIN_BARS = 8  # a back-to-back repeat must be at least this long
REPEAT_MIN_SHARE = 0.5  # share of beats linked to their copy for a split
LINK_MIN_SHARE = 0.4  # share of beats linked for two sections to share a label
LINK_MIN_RATIO = 0.6  # ... and their lengths must be at least this similar


@dataclass
class Span:
    start: float
    end: float
    label: str


@dataclass
class Grid:
    """Unit (beat) and bar bookkeeping; times in seconds."""

    unit_bounds: np.ndarray  # n_units + 1 times: 0, beats..., duration
    bar_starts: np.ndarray  # unit index at which each bar starts (bar 0 starts at unit 0)
    virtual_bars: int  # bar lines inferred where no downbeat was detected
    beats_per_bar: int

    @property
    def n_units(self) -> int:
        return len(self.unit_bounds) - 1

    @property
    def n_bars(self) -> int:
        return len(self.bar_starts)

    def bar_units(self, b: int) -> tuple[int, int]:
        lo = int(self.bar_starts[b])
        hi = int(self.bar_starts[b + 1]) if b + 1 < self.n_bars else self.n_units
        return lo, hi

    def bar_time(self, b: int) -> float:
        return float(self.unit_bounds[self.bar_starts[b]]) if b < self.n_bars else float(self.unit_bounds[-1])


@dataclass
class Analysis:
    spans: list[Span]
    bars: list[tuple[int, int]] = field(default_factory=list)  # (start bar, end bar) per span
    split_repeats: int = 0
    notes: list[str] = field(default_factory=list)


# --------------------------------------------------------------------------- #
# Grid
# --------------------------------------------------------------------------- #


def _downbeat_flags(b: np.ndarray, downbeats: list[float], tolerance: float = 0.07) -> np.ndarray:
    """For each beat in ``b`` (sorted): is a downbeat within ``tolerance`` seconds of it?"""
    flags = np.zeros(len(b), dtype=bool)
    db = np.asarray(sorted(float(x) for x in downbeats), dtype=np.float64)
    if len(b) == 0 or len(db) == 0:
        return flags
    right = np.clip(np.searchsorted(b, db), 0, len(b) - 1)
    left = np.clip(right - 1, 0, len(b) - 1)
    nearest = np.where(np.abs(b[left] - db) <= np.abs(b[right] - db), left, right)
    ok = np.abs(b[nearest] - db) <= tolerance
    flags[nearest[ok]] = True
    return flags


def thin_beats(b: np.ndarray, downbeats: list[float], max_units: int) -> tuple[np.ndarray, str | None]:
    """At most ``max_units`` of the beats ``b``, keeping bar lines exact where possible.

    The graph and embedding cost O(n^2) memory and O(n^3) time in units, so very long inputs
    keep every downbeat plus, inside each bar, every ``step``-th beat counted from its bar line
    (the smallest step that fits). With more bars than ``max_units`` (well over an hour of
    music), only every g-th downbeat is kept and a "bar" of the analysis spans g bars; without
    downbeats, every step-th beat.
    """
    if len(b) <= max_units:
        return b, None
    is_db = _downbeat_flags(b, downbeats)
    db_idx = np.flatnonzero(is_db)
    i = np.arange(len(b))
    if len(db_idx) == 0:
        step = int(math.ceil(len(b) / max_units))
        return b[::step], f"long input without downbeats: features use every {step} beats"
    if len(db_idx) <= max_units:
        latest = np.maximum.accumulate(np.where(is_db, i, -1))  # last downbeat at or before each beat
        # Position in the bar; beats before the first downbeat count back from it (a pickup).
        pos = np.where(latest >= 0, i - latest, db_idx[0] - i)
        for step in range(2, int(pos.max()) + 2):
            keep = is_db | (pos % step == 0)
            if keep.sum() <= max_units:
                return b[keep], f"long input: features use every {step} beats within each bar (and every downbeat)"
    group = int(math.ceil(len(db_idx) / max_units))
    return (b[db_idx[::group]],
            f"very long input: features use every {group} downbeats, so one analysis bar spans {group} bars")


def build_grid(beats: list[float], downbeats: list[float], duration: float) -> tuple[Grid, list[str]]:
    """Units at beats; bars at downbeats, with gaps filled at the prevailing bar length."""
    notes: list[str] = []
    min_gap = HOP / SR  # beats closer than one feature frame would make empty units
    b = np.asarray(sorted(float(x) for x in beats if min_gap <= float(x) <= duration - min_gap), dtype=np.float64)
    if len(b) == 0:
        notes.append("no beats detected: using a 0.5 s pseudo-beat grid")
        b = np.arange(0.5, duration - min_gap, 0.5)
    if len(b) == 0:
        # Shorter than one pseudo beat: one unit, one bar (analyze() reports a single section).
        return Grid(unit_bounds=np.array([0.0, float(duration)]), bar_starts=np.zeros(1, dtype=int),
                    virtual_bars=0, beats_per_bar=4), notes
    keep = [0]
    for i in range(1, len(b)):
        if b[i] - b[keep[-1]] >= min_gap:
            keep.append(i)
    b = b[keep]
    b, note = thin_beats(b, downbeats, MAX_UNITS)
    if note:
        notes.append(note)
    bounds = np.concatenate([[0.0], b, [duration]])
    starts = bounds[:-1]
    first_beat_unit = 1  # unit 0 is the lead-in before the first beat

    # Downbeats -> unit indices (they are copies of beat times; allow a little slack).
    db_units: list[int] = []
    for d in sorted(float(x) for x in downbeats):
        if not 0.0 <= d < duration:
            continue
        j = int(np.argmin(np.abs(starts - d)))
        if abs(starts[j] - d) <= 0.07 and (not db_units or j > db_units[-1]):
            db_units.append(max(j, first_beat_unit) if d >= min_gap else j)

    if len(db_units) >= 2:
        vals, counts = np.unique(np.diff(db_units), return_counts=True)
        nb = int(vals[np.argmax(counts)])
    else:
        nb = 4
        notes.append("fewer than two downbeats: assuming 4 beats per bar from the first beat")
        if not db_units:
            db_units = [first_beat_unit]
    nb = max(nb, 1)

    # Fill bar lines: whole bars before the first downbeat, inside long gaps, after the last one.
    virtual = 0
    filled: list[int] = []
    k = db_units[0] - nb
    while k >= first_beat_unit:
        filled.append(k)
        virtual += 1
        k -= nb
    for i, u in enumerate(db_units):
        filled.append(u)
        nxt = db_units[i + 1] if i + 1 < len(db_units) else None
        if nxt is not None and nxt - u >= 2 * nb:
            for j in range(1, (nxt - u) // nb):
                if nxt - (u + j * nb) >= max(2, nb // 2):
                    filled.append(u + j * nb)
                    virtual += 1
    last = max(filled)
    j = 1
    while last + j * nb < len(starts) and len(starts) - (last + j * nb) >= max(2, nb // 2):
        filled.append(last + j * nb)
        virtual += 1
        j += 1
    filled = sorted(set(filled))
    # Bar 0 starts at unit 0: the lead-in and a pickup belong to the first bar.
    filled[0] = 0
    return Grid(unit_bounds=bounds, bar_starts=np.asarray(filled, dtype=int), virtual_bars=virtual,
                beats_per_bar=nb), notes


# --------------------------------------------------------------------------- #
# Features
# --------------------------------------------------------------------------- #


def unit_features(samples: np.ndarray, grid: Grid, report: Reporter | None = None
                  ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Per-unit chroma (12 x n), MFCC (13 x n) and loudness (dBFS, n)."""
    if report:
        report(0.0, "Computing constant-Q chroma")
    chroma, _tuning = dsp.chroma_from_cqt(dsp.cqt(samples, SR, hop=HOP, magnitude=True))
    if report:
        report(0.6, "Computing MFCCs")
    m = dsp.mfcc(samples, SR, n_mfcc=13, hop=HOP)
    n = min(chroma.shape[1], m.shape[1])
    chroma, m = chroma[:, :n], m[:, :n]
    frames = np.round(grid.unit_bounds * SR / HOP).astype(int)
    frames[-1] = n
    ch = dsp.sync(chroma, frames, "mean")
    mf = dsp.sync(m, frames, "mean")
    # Mean power per unit, one unit at a time (a float64 cumulative sum over the whole signal
    # would need four signal-length float64 arrays: ~2.5 GB per hour of audio).
    edges = np.clip(np.round(grid.unit_bounds * SR).astype(int), 0, len(samples))
    energy = np.array([np.dot(seg, seg) for seg in (samples[a:b].astype(np.float64)
                                                    for a, b in zip(edges[:-1], edges[1:]))])
    width = np.maximum(np.diff(edges), 1)
    loud = 10.0 * np.log10(np.maximum(energy / width, 1e-12))
    if report:
        report(1.0, "Features ready")
    return ch, mf, loud


def active_range(loud: np.ndarray) -> tuple[int, int]:
    """Units [lo, hi) between the silent lead-in and the silent tail."""
    ref = float(np.percentile(loud, 90))
    active = loud > max(ref - SILENCE_DB, ABSOLUTE_SILENCE_DB)
    if not active.any():
        return 0, 0  # nothing audible at all
    lo = int(np.argmax(active))
    hi = len(active) - int(np.argmax(active[::-1]))
    return lo, hi


# --------------------------------------------------------------------------- #
# Graph and embedding (McFee & Ellis 2014)
# --------------------------------------------------------------------------- #


def _sq_dists(x: np.ndarray) -> np.ndarray:
    """Pairwise squared Euclidean distances between the columns of x (d, n)."""
    g = x.T @ x
    sq = np.diag(g)
    return np.maximum(sq[:, None] + sq[None, :] - 2.0 * g, 0.0)


def _delay_embed(x: np.ndarray, steps: int = 1) -> np.ndarray:
    """Stack each column with its ``steps`` predecessors (edge-padded)."""
    parts = [x]
    for s in range(1, steps + 1):
        parts.append(np.concatenate([np.repeat(x[:, :1], s, axis=1), x[:, :-s]], axis=1))
    return np.concatenate(parts, axis=0)


def knn_k(n: int) -> int:
    return 1 + int(math.ceil(2.0 * math.log2(max(n, 2))))


def recurrence(d2: np.ndarray, k: int, exclude: int = EXCLUDE_BEATS) -> tuple[np.ndarray, float]:
    """Mutual k-nearest-neighbour links (none within ``exclude`` units), and the kernel
    bandwidth sigma^2 = mean squared distance to the k-th neighbour (paper section 4.2)."""
    n = d2.shape[0]
    masked = d2.copy()
    idx = np.arange(n)
    masked[np.abs(idx[:, None] - idx[None, :]) <= exclude] = np.inf
    k = max(1, min(k, n - 2 * exclude - 1))
    order = np.argsort(masked, axis=1, kind="stable")[:, :k]
    knn = np.zeros((n, n), dtype=bool)
    knn[np.repeat(np.arange(n), k), order.ravel()] = True
    knn &= np.isfinite(masked)
    kth = masked[np.arange(n), order[:, -1]]
    kth = kth[np.isfinite(kth)]
    if len(kth):
        sigma2 = float(np.mean(kth))
    else:
        positive = d2[d2 > 0]
        sigma2 = float(np.median(positive)) if len(positive) else 1.0
    return knn & knn.T, max(sigma2, 1e-12)


def filter_diagonals(r: np.ndarray, half: int) -> np.ndarray:
    """Majority vote along each diagonal over 2*half + 1 positions (paper eq. 2); positions
    outside the matrix do not vote."""
    n = r.shape[0]
    if half <= 0:
        return r.copy()
    out = np.zeros_like(r)
    for lag in range(1, n):
        diag = np.diagonal(r, offset=lag).astype(np.int32)
        if not diag.any():
            continue
        c = np.concatenate([[0], np.cumsum(diag)])
        idx = np.arange(len(diag))
        lo = np.maximum(idx - half, 0)
        hi = np.minimum(idx + half + 1, len(diag))
        rows = idx[2 * (c[hi] - c[lo]) > (hi - lo)]
        out[rows, rows + lag] = True
    return out | out.T


def affinity(chroma: np.ndarray, mfcc: np.ndarray, majority_half: int) -> tuple[np.ndarray, np.ndarray]:
    """Sequence-augmented affinity A (paper eq. 9) and the filtered recurrence R'."""
    n = chroma.shape[1]
    # Repetition features: L2-normalised chroma and standardised MFCC without the energy
    # coefficient, each half scaled to unit RMS norm so neither harmony nor timbre dominates.
    ch = chroma / np.maximum(np.linalg.norm(chroma, axis=0, keepdims=True), 1e-9)
    tim = mfcc[1:]
    tim = (tim - tim.mean(axis=1, keepdims=True)) / np.maximum(tim.std(axis=1, keepdims=True), 1e-9)
    tim = tim / math.sqrt(tim.shape[0])
    d2 = _sq_dists(np.concatenate([_delay_embed(ch), _delay_embed(tim)], axis=0))
    k = knn_k(n)
    r, sigma2 = recurrence(d2, k)
    r = filter_diagonals(r, majority_half)
    rep = r * np.exp(-d2 / (2.0 * sigma2))

    # Local (sequence) affinity from MFCC, Gaussian with a k-NN bandwidth.
    m = (mfcc - mfcc.mean(axis=1, keepdims=True)) / np.maximum(mfcc.std(axis=1, keepdims=True), 1e-9)
    _, sigma_loc = recurrence(_sq_dists(m), k)
    path = np.exp(-np.sum(np.diff(m, axis=1) ** 2, axis=0) / (2.0 * sigma_loc))
    loc = np.diag(path, 1) + np.diag(path, -1)

    deg_loc = loc.sum(axis=1)
    tot = deg_loc + rep.sum(axis=1)
    mu = float(deg_loc @ tot / max(tot @ tot, 1e-12))  # eq. 7
    return mu * rep + (1.0 - mu) * loc, r


def spectral_embedding(a: np.ndarray, n_vectors: int, smooth: int) -> np.ndarray:
    """Bottom eigenvectors of the symmetric normalised Laplacian, median-filtered over time."""
    deg = a.sum(axis=1)
    inv = 1.0 / np.sqrt(np.maximum(deg, 1e-12))
    lap = np.eye(len(a)) - (inv[:, None] * a * inv[None, :])
    _vals, vecs = scipy.linalg.eigh(lap, subset_by_index=[0, min(n_vectors, len(a)) - 1])
    if smooth > 1 and len(a) > smooth:
        vecs = scipy.ndimage.median_filter(vecs, size=(smooth, 1), mode="nearest")
    return vecs


def structure_novelty(r: np.ndarray, smooth_time: float, smooth_lag: float = 1.0) -> np.ndarray:
    """Boundary novelty from structure features (Serra, Müller, Grosche & Arcos, 2014).

    Row i of the circular time-lag matrix, L[i, l] = R[i, (i + l) mod n], says at which lags unit
    i repeats. Inside a section those lags are stable; they change where a section ends, even
    between two back-to-back copies (the first copy repeats at +lag, the second at -lag).
    Returns novelty[i] in 0..1 for a boundary at the *start* of unit i (novelty[0] = 0).
    """
    n = r.shape[0]
    if n < 3:
        return np.zeros(n)
    idx = (np.arange(n)[:, None] + np.arange(n)[None, :]) % n
    lag = r[np.arange(n)[:, None], idx].astype(np.float64)
    lag = scipy.ndimage.gaussian_filter(lag, sigma=(smooth_time, smooth_lag), mode=("nearest", "wrap"))
    nov = np.zeros(n)
    nov[1:] = np.sum(np.diff(lag, axis=0) ** 2, axis=1)
    top = np.percentile(nov[1:], 99) if n > 2 else 0.0
    return np.clip(nov / top, 0.0, 1.0) if top > 0 else nov


def bar_novelty(nov_units: np.ndarray, grid: Grid, offset: int) -> np.ndarray:
    """Novelty at each bar line: the strongest unit novelty within one beat of it, relative to
    the strongest bar novelty within ±NOVELTY_CONTEXT_BARS (so a sparse verse or a dense intro
    elsewhere in the song does not mask local boundaries), floored to avoid amplifying noise."""
    out = np.zeros(grid.n_bars)
    n = len(nov_units)
    for b in range(1, grid.n_bars):
        u = int(grid.bar_starts[b]) - offset
        lo, hi = max(u - 1, 0), min(u + 2, n)
        if lo < hi:
            out[b] = float(nov_units[lo:hi].max())
    context = scipy.ndimage.maximum_filter1d(out, size=2 * NOVELTY_CONTEXT_BARS + 1, mode="nearest")
    return np.clip(out / np.maximum(context, NOVELTY_FLOOR), 0.0, 1.0)


def bar_embeddings(vecs: np.ndarray, grid: Grid, levels: range) -> list[np.ndarray]:
    """Per level m: the first m eigenvectors, row-normalised (Algorithm 1), averaged per bar."""
    widths = np.diff(grid.unit_bounds)
    out = []
    for m in levels:
        y = vecs[:, :m]
        y = y / np.maximum(np.linalg.norm(y, axis=1, keepdims=True), 1e-12)
        e = np.empty((grid.n_bars, m))
        for b in range(grid.n_bars):
            lo, hi = grid.bar_units(b)
            w = widths[lo:hi]
            e[b] = (y[lo:hi] * w[:, None]).sum(axis=0) / max(w.sum(), 1e-12)
        out.append(e / np.maximum(np.linalg.norm(e, axis=1, keepdims=True), 1e-12))
    return out


# --------------------------------------------------------------------------- #
# Boundaries: dynamic programming over bars
# --------------------------------------------------------------------------- #

# Cost (nats) of a section length in bars. Pop sections are mostly 8 or 16 bars long, often 4
# or 12; odd lengths happen (extensions, pickups) but need evidence.
_INTERIOR_COST = {1: 6.0, 2: 4.0, 3: 4.0, 4: 1.0, 5: 3.0, 6: 2.0, 7: 3.0, 8: 0.0, 9: 3.0, 10: 2.0,
                  11: 3.0, 12: 1.0, 13: 3.0, 14: 2.5, 15: 3.0, 16: 0.5, 20: 2.0, 24: 1.5, 32: 2.0}
# Intros and outros (the first and last section) are often short, and the first bar may be a
# pickup and the last a ringing chord, so short edge sections are cheap.
_EDGE_COST = {1: 2.0, 2: 1.0, 3: 1.5, 4: 0.3, 5: 1.5, 6: 1.0, 7: 1.5, 8: 0.0, 9: 1.5, 10: 1.5}


def length_cost(n_bars: int, edge: bool) -> float:
    if edge and n_bars in _EDGE_COST:
        return _EDGE_COST[n_bars]
    if n_bars in _INTERIOR_COST:
        return _INTERIOR_COST[n_bars]
    if n_bars < 32:
        return 3.0 if n_bars % 4 else 2.0
    return 2.5 + (n_bars - 32) / 16.0


def segment_bars(levels: list[np.ndarray], novelty: np.ndarray | None = None, weight: float = EVIDENCE_WEIGHT,
                 section_cost: float = SECTION_COST, novelty_weight: float = NOVELTY_WEIGHT,
                 max_len: int = MAX_SECTION_BARS) -> list[int]:
    """Bar indices where sections start (always including 0), by exact dynamic programming.

    Section cost = weight * spread + length_cost + section_cost - novelty_weight * novelty[start],
    where spread is the mean over levels of sum_b ||e_b - mean||^2 (bars of one section type
    have ~0 spread) and novelty rewards starting a section where the repetition structure changes.
    """
    n = levels[0].shape[0]
    nov = np.zeros(n) if novelty is None else np.asarray(novelty, dtype=np.float64)
    prefix = [np.vstack([np.zeros((1, e.shape[1])), np.cumsum(e, axis=0)]) for e in levels]
    best = np.full(n + 1, np.inf)
    best[0] = 0.0
    back = np.zeros(n + 1, dtype=int)
    for j in range(1, n + 1):
        i = np.arange(max(0, j - max_len), j)
        length = j - i
        spread = np.zeros(len(i))
        for p in prefix:
            s = p[j] - p[i]
            spread += length - np.einsum("ij,ij->i", s, s) / length
        spread /= len(prefix)
        edge = (i == 0) | (j == n)
        lc = np.array([length_cost(int(L), bool(e)) for L, e in zip(length, edge)])
        total = best[i] + weight * spread + lc + section_cost - novelty_weight * nov[i]
        k = int(np.argmin(total))
        best[j], back[j] = total[k], i[k]
    starts = []
    j = n
    while j > 0:
        j = int(back[j])
        starts.append(j)
    return sorted(starts)


# --------------------------------------------------------------------------- #
# Repetition: splitting back-to-back copies, and labels
# --------------------------------------------------------------------------- #


def near_links(r: np.ndarray) -> np.ndarray:
    """near[u, v]: unit u is linked to unit v - 1, v or v + 1 (one beat of slack)."""
    near = r.astype(bool, copy=True)
    near[:, 1:] |= r[:, :-1]
    near[:, :-1] |= r[:, 1:]
    return near


def repeat_share(r: np.ndarray, grid: Grid, a: int, b: int, length: int, near: np.ndarray | None = None) -> float:
    """Share of beats in bars [a, a+length) linked (±1 beat) to the same beat of bars [b, b+length).

    Bars are compared beat by beat from their bar lines, over the shorter of each pair of bars.
    ``near`` is :func:`near_links` of ``r``, passed in by callers that ask many times.
    """
    if near is None:
        near = near_links(r)
    n = r.shape[0]
    k = np.arange(max(length, 0))
    k = k[(a + k < grid.n_bars) & (b + k < grid.n_bars)]  # stops at the last bar (a prefix of k)
    if len(k) == 0:
        return 0.0
    starts = np.asarray(grid.bar_starts)
    ends = np.append(starts[1:], grid.n_units)
    lo1, lo2 = starts[a + k], starts[b + k]
    m = np.maximum(np.minimum(ends[a + k] - lo1, ends[b + k] - lo2), 0)
    count = int(m.sum())
    if count == 0:
        return 0.0
    offset = np.arange(count) - np.repeat(np.cumsum(m) - m, m)  # 0, 1, .. within each bar pair
    u = np.repeat(lo1, m) + offset
    v = np.repeat(lo2, m) + offset
    ok = (u < n) & (v < n)
    return float(near[u[ok], v[ok]].mean()) if ok.any() else 0.0


def split_repeats(sections: list[tuple[int, int]], r: np.ndarray, grid: Grid) -> tuple[list[tuple[int, int]], int]:
    """Split sections that are back-to-back copies of a shorter section."""
    out: list[tuple[int, int]] = []
    splits = 0
    near = near_links(r)
    for s, e in sections:
        n = e - s
        for parts in (2, 3, 4):
            if n % parts or n // parts < REPEAT_MIN_BARS:
                continue
            step = n // parts
            shares = [repeat_share(r, grid, s + p * step, s + (p + 1) * step, step, near) for p in range(parts - 1)]
            if min(shares) >= REPEAT_MIN_SHARE:
                out.extend((s + p * step, s + (p + 1) * step) for p in range(parts))
                splits += parts - 1
                break
        else:
            out.append((s, e))
    return out, splits


def section_similarity(r: np.ndarray, grid: Grid, x: tuple[int, int], y: tuple[int, int],
                       near: np.ndarray | None = None) -> float:
    """Best repetition share between two sections over alignments shifted by -1, 0, +1 bar."""
    if near is None:
        near = near_links(r)
    lx, ly = x[1] - x[0], y[1] - y[0]
    length = min(lx, ly)
    best = 0.0
    for shift in (0, -1, 1):
        a, b = x[0], y[0] + shift
        if b < 0 or b + length > grid.n_bars or (b < a + length and b + length > a):
            continue
        best = max(best, repeat_share(r, grid, a, b, length, near), repeat_share(r, grid, b, a, length, near))
    return best


def label_sections(sections: list[tuple[int, int]], r: np.ndarray, grid: Grid) -> list[int]:
    """Group sections that repeat each other (union-find); returns a group id per section."""
    parent = list(range(len(sections)))
    near = near_links(r)

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i in range(len(sections)):
        for j in range(i + 1, len(sections)):
            if find(i) == find(j):
                continue  # already one group: comparing them again cannot change anything
            li, lj = sections[i][1] - sections[i][0], sections[j][1] - sections[j][0]
            if min(li, lj) / max(li, lj) < LINK_MIN_RATIO:
                continue
            if section_similarity(r, grid, sections[i], sections[j], near) >= LINK_MIN_SHARE:
                parent[find(j)] = find(i)
    return [find(i) for i in range(len(sections))]


# --------------------------------------------------------------------------- #
# Entry point
# --------------------------------------------------------------------------- #


def letter(i: int) -> str:
    return chr(ord("A") + i) if i < 26 else f"{chr(ord('A') + i % 26)}{i // 26 + 1}"


def contract_problems(spans: list[Span], duration: float) -> list[str]:
    """What, if anything, keeps ``spans`` from meeting the SectionsFile contract: non-empty,
    contiguous, covering [0, round(duration, 4)] exactly, each section longer than zero."""
    if not spans:
        return ["no sections"]
    problems = []
    if spans[0].start != 0.0:
        problems.append(f"the first section starts at {spans[0].start}, not 0")
    if spans[-1].end != round(duration, 4):
        problems.append(f"the last section ends at {spans[-1].end}, not at the duration {round(duration, 4)}")
    problems += [f"gap or overlap at {a.end} / {b.start}" for a, b in zip(spans, spans[1:]) if a.end != b.start]
    problems += [f"empty section at {s.start}" for s in spans if not s.end > s.start]
    problems += [f"section without a label at {s.start}" for s in spans if not s.label]
    return problems


def to_spans(sections: list[tuple[int, int]], groups: list[int], grid: Grid) -> list[Span]:
    order: dict[int, int] = {}
    spans = []
    for (s, e), g in zip(sections, groups):
        start = 0.0 if s == 0 else grid.bar_time(s)
        end = float(grid.unit_bounds[-1]) if e >= grid.n_bars else grid.bar_time(e)
        spans.append(Span(round(start, 4), round(end, 4), letter(order.setdefault(g, len(order)))))
    return spans


def analyze(samples: np.ndarray, duration: float, beats: list[float], downbeats: list[float],
            report: Reporter | None = None) -> Analysis:
    """Sections for a mono 22.05 kHz signal and its beat grid."""
    whole = Analysis(spans=[Span(0.0, round(duration, 4), "A")])
    grid, notes = build_grid(beats, downbeats, duration)
    whole.notes = notes
    if grid.n_units < MIN_UNITS or grid.n_bars < MIN_BARS:
        notes.append(f"too short for structure analysis ({grid.n_units} beats, {grid.n_bars} bars): one section")
        whole.bars = [(0, grid.n_bars)]
        return whole

    chroma, mfcc, loud = unit_features(samples, grid, (lambda f, msg: report(0.6 * f, msg)) if report else None)
    lo, hi = active_range(loud)
    if hi - lo < MIN_UNITS:
        notes.append("almost no audible music: one section")
        whole.bars = [(0, grid.n_bars)]
        return whole
    if report:
        report(0.65, "Building the repetition graph")
    a, r_active = affinity(chroma[:, lo:hi], mfcc[:, lo:hi], majority_half=max(3, grid.beats_per_bar))
    r = np.zeros((grid.n_units, grid.n_units), dtype=bool)
    r[lo:hi, lo:hi] = r_active

    if report:
        report(0.75, "Spectral embedding")
    n_levels = max(2, min(MAX_LEVELS, grid.n_bars // 2))
    smooth = max(1, min(EVEC_SMOOTH, (hi - lo) // 8) | 1)
    vecs_active = spectral_embedding(a, n_levels, smooth)
    vecs = np.empty((grid.n_units, vecs_active.shape[1]))
    vecs[lo:hi] = vecs_active
    vecs[:lo] = vecs_active[0]  # silent lead-in / tail: same as the nearest audible unit
    vecs[hi:] = vecs_active[-1]
    levels = bar_embeddings(vecs, grid, range(2, vecs.shape[1] + 1))

    nov_units = structure_novelty(r_active.astype(np.float64), smooth_time=max(1.0, grid.beats_per_bar / 2.0))
    novelty = bar_novelty(nov_units, grid, offset=lo)

    if report:
        report(0.85, "Finding section boundaries")
    starts = segment_bars(levels, novelty)
    sections = [(s, e) for s, e in zip(starts, starts[1:] + [grid.n_bars])]
    sections, splits = split_repeats(sections, r, grid)
    if report:
        report(0.95, "Labelling repeated sections")
    groups = label_sections(sections, r, grid)
    if grid.virtual_bars:
        notes.append(f"{grid.virtual_bars} bar lines were inferred where no downbeat was detected")
    return Analysis(spans=to_spans(sections, groups, grid), bars=sections, split_repeats=splits, notes=notes)
