"""Note segmentation: turn a frame-wise F0 track into sung notes.

Input is one frame per ``hop_s`` seconds (SwiftF0: 16 ms) with a pitch in Hz, a voicing
confidence (SwiftF0 calibrates it so that >= 0.5 means voiced) and a loudness in dBFS.
Output is a list of :class:`Note` (start/end in seconds, fractional MIDI pitch, confidence).

The pipeline, in order (each step is a function below and is unit-tested on its own):

1. **Voicing** (:func:`voicing_mask`). A frame is voiced when the tracker is confident *and*
   the frame is loud enough relative to the singing level (separated stems carry quiet bleed
   from other instruments).  Hysteresis lets a phrase continue through frames of moderate
   confidence, and short holes are bridged when the pitch continues across them and the
   level does not dip (a tracker dropout, not a consonant).
2. **Octave errors** (:func:`fix_octave_jumps`). Short excursions of about ±12 semitones
   away from the local median pitch are folded back.
3. **Pitch segmentation** (:func:`segment_run`). Within each voiced run, a dynamic programme
   finds piecewise-constant pitch levels that minimise
   ``sum over frames of confidence * min(|pitch - level|, cap) + note_cost * number of notes``.
   The L1 deviation makes a level the (weighted) median of its frames, so vibrato, which
   oscillates around the note's centre, costs the same whether or not it is split and is
   never split; a scoop or slide into a note is too short to pay for a note of its own.  A
   new pitch must last long enough (about ``note_cost / interval``) to become a note.
4. **Onset refinement** (:func:`refine_boundaries`). The pitch of a new note becomes
   measurable only after the previous note's sound has given way, typically 30-80 ms after
   the syllable starts (median 46-51 ms on the fixtures), while the level dips at the
   articulation and rises with the new syllable.  Each boundary between notes of different
   pitch moves back to the attack after a level valley shortly before it
   (:func:`onset_candidates`), or, without one, to the start of the confidence dip of the
   hand-over (two pitches at once, or a glide, make the tracker less sure).
5. **Re-articulation** (:func:`reattacks`, :func:`split_reattacks`). A note repeated at the
   same pitch has no pitch change: a strong level rise out of a valley splits it, and so does
   a moderate rise where the voicing confidence also dips (a consonant).  Tremolo moves only
   the level and is not split.
6. **Clean-up** (:func:`postprocess`): slides fold into the note they lead into or out of
   (:func:`absorb_glides`; a slow portamento, which the DP cuts into a staircase of short
   pieces, is taken as a whole), a short note an octave away from neighbours on both sides
   is folded, same-pitch notes across tiny gaps merge, each note ends where its level falls
   away fast (:func:`trim_release`; release and reverb tails, while a decrescendo is kept),
   and very short notes go.
7. **Pitch and confidence** per note (:func:`describe`): the median of the frames that
   belong to the note's pitch (transition frames excluded), and a confidence from voicing,
   stability, level and length.

All times are in seconds from the start of the audio (frame ``i`` is centred on ``t0 + i*hop``).
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

SEGMENTER_VERSION = "2"


@dataclass
class SegmenterConfig:
    # --- voicing
    voiced_conf: float = 0.5  # SwiftF0 calibration: voiced at >= 0.5
    sustain_conf: float = 0.3  # hysteresis: a phrase continues through frames this confident
    gate_rel_db: float = 30.0  # unvoiced when quieter than (singing level - this)
    gate_abs_db: float = -60.0  # ... or quieter than this absolute level
    level_percentile: float = 95.0  # "singing level" = this percentile of confident frames
    min_singing_db: float = -50.0  # below this the stem holds only separation bleed: no notes
    bridge_max_s: float = 0.05  # bridge unvoiced holes up to this long ...
    bridge_max_semitones: float = 0.8  # ... when the pitch continues across them ...
    bridge_max_dip_db: float = 6.0  # ... and the level does not dip more than this
    min_run_s: float = 0.05  # voiced runs shorter than this are dropped
    # --- octave errors
    octave_window_s: float = 0.4  # median window for the local reference pitch
    octave_tolerance: float = 1.5  # semitones around +-12 that count as an octave error
    # --- pitch segmentation (dynamic programme)
    note_cost_s: float = 0.08  # cost of a note, in seconds of 1-semitone deviation
    deviation_cap: float = 2.0  # semitones: a frame can cost at most this much
    grid_step: float = 0.1  # semitones between candidate pitch levels
    min_weight: float = 0.3  # floor for a frame's confidence weight
    # --- onsets from the level envelope
    valley_halfwidth: int = 2  # frames on each side a valley must be the minimum of
    rise_window_s: float = 0.096  # rise is measured over this long after a valley
    onset_rise_db: float = 3.0  # a valley followed by at least this rise is an onset candidate
    attack_db: float = 12.0  # the attack starts where the level comes within this of the rise's peak
    refine_before_s: float = 0.12  # search this far before a pitch boundary for its onset ...
    refine_after_s: float = 0.016  # ... and this far after
    refine_expected_lag_s: float = 0.048  # typical delay of the pitch change after the onset
    dip_conf: float = 0.03  # without a valley: frames this far below the note's confidence ...
    dip_max_s: float = 0.064  # ... form the hand-over dip, at most this long
    reattack_rise_db: float = 9.5  # a rise this strong splits a note at the same pitch
    reattack_depth_db: float = 3.0  # ... from a valley at least this far below the level before
    articulation_rise_db: float = 5.0  # a weaker rise splits too when the voicing also dips ...
    articulation_conf: float = 0.5  # ... below this confidence in the valley (a consonant)
    # --- clean-up
    glide_max_s: float = 0.16  # a "note" this short that only slides ...
    glide_min_semitones: float = 0.5  # ... at least this far ...
    glide_join_semitones: float = 1.0  # ... ending this close to its neighbour's pitch joins it
    slide_max_s: float = 0.4  # portamento between two notes: pieces up to this long ...
    slide_min_coverage: float = 0.4  # ... sliding across at least this share of the interval ...
    slide_max_residual: float = 0.12  # ... on a straight line (fit residual within this share of the travel),
    slide_max_backtrack: float = 0.1  # ... moving back by at most this share of the travel ...
    slide_hold_band: float = 0.4  # ... and never holding a pitch: no stretch within this band (semitones) ...
    slide_hold_max_s: float = 0.096  # ... this long (a slide of at least 4 semitones/s has none)
    min_note_s: float = 0.06  # notes shorter than this are dropped
    release_db: float = 6.0  # a note ends once its level stays this far below its median (0: off) ...
    release_rate_db_s: float = 25.0  # ... where it falls at least this fast (a release, not a decrescendo)
    release_window_s: float = 0.096  # ... measured over this long
    merge_gap_s: float = 0.035  # same-pitch notes this close are one note ...
    merge_max_semitones: float = 0.5  # ... when their pitches are this close
    octave_note_max_s: float = 0.6  # note-level octave fix only for notes up to this long
    octave_context_s: float = 1.5  # neighbours within this distance give the context
    # --- note description
    trim_edge_s: float = 0.032  # frames this close to a pitch boundary are not used for pitch


@dataclass
class Note:
    start: float
    end: float
    pitch: float  # fractional MIDI
    confidence: float
    # frame indices [first, last) of the note (after refinement); kept for diagnostics
    first: int = field(default=0, repr=False)
    last: int = field(default=0, repr=False)

    @property
    def midi(self) -> int:
        return int(np.floor(self.pitch + 0.5))

    @property
    def duration(self) -> float:
        return self.end - self.start


@dataclass
class _Seg:
    """A note under construction, in frame indices [a, b) (b exclusive)."""

    a: int
    b: int
    level: float  # semitones (fractional MIDI)
    pitch_a: int = -1  # frames of the note's own pitch start here (before refinement moved a)
    joined_left: bool = False  # True when the previous note ends exactly at a (legato)
    pitch_b: int = -1  # ... and end here (a fall-off absorbed at the end lies beyond it)

    def __post_init__(self) -> None:
        if self.pitch_a < 0:
            self.pitch_a = self.a
        if self.pitch_b < 0:
            self.pitch_b = self.b

    def own_frames(self) -> tuple[int, int]:
        """[first, last) frames that carry the note's own pitch (no scoop, fall or hand-over)."""
        a, b = max(self.a, self.pitch_a), min(self.b, self.pitch_b)
        return (a, b) if b > a else (self.a, self.b)


# --------------------------------------------------------------------------- helpers


def hz_to_midi(hz: np.ndarray) -> np.ndarray:
    hz = np.asarray(hz, dtype=np.float64)
    out = np.full(hz.shape, np.nan)
    ok = np.isfinite(hz) & (hz > 0)
    out[ok] = 69.0 + 12.0 * np.log2(hz[ok] / 440.0)
    return out


def midi_to_hz(midi: np.ndarray | float) -> np.ndarray | float:
    return 440.0 * 2.0 ** ((np.asarray(midi, dtype=np.float64) - 69.0) / 12.0)


def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """[start, end) index pairs of the True runs in ``mask``."""
    if mask.size == 0:
        return []
    d = np.diff(np.concatenate(([0], mask.astype(np.int8), [0])))
    starts = np.flatnonzero(d == 1)
    ends = np.flatnonzero(d == -1)
    return list(zip(starts.tolist(), ends.tolist()))


def _frames(seconds: float, hop: float) -> int:
    return max(1, int(round(seconds / hop)))


def singing_level(conf: np.ndarray, loud: np.ndarray, cfg: SegmenterConfig) -> float | None:
    """The level of loud singing: a high percentile of the confidently voiced frames."""
    sel = (conf >= cfg.voiced_conf) & np.isfinite(loud) & (loud > -100.0)
    if sel.sum() < 3:
        return None
    return float(np.percentile(loud[sel], cfg.level_percentile))


# --------------------------------------------------------------------------- 1. voicing


def voicing_mask(midi: np.ndarray, conf: np.ndarray, loud: np.ndarray, hop: float,
                 cfg: SegmenterConfig) -> np.ndarray:
    """Boolean mask of voiced frames (see module docstring, step 1)."""
    n = len(conf)
    has_pitch = np.isfinite(midi)
    level = singing_level(conf, loud, cfg)
    if level is None or level < cfg.min_singing_db:
        return np.zeros(n, dtype=bool)
    gate = max(cfg.gate_abs_db, level - cfg.gate_rel_db)
    loud_ok = loud >= gate
    strong = has_pitch & loud_ok & (conf >= cfg.voiced_conf)
    weak = has_pitch & loud_ok & (conf >= cfg.sustain_conf)

    # Hysteresis: weak frames join a run only when the run contains a strong frame and the
    # pitch stays continuous (a weak frame far off pitch is more likely bleed than voice).
    voiced = np.zeros(n, dtype=bool)
    for a, b in _runs(weak):
        if not strong[a:b].any():
            continue
        seg = np.zeros(b - a, dtype=bool)
        seg[strong[a:b]] = True
        idx = np.flatnonzero(seg)
        # extend from strong frames outwards through pitch-continuous weak frames
        for direction in (1, -1):
            order = idx if direction == 1 else idx[::-1]
            for i in order:
                j = i + direction
                while 0 <= j < b - a and not seg[j] and abs(midi[a + j] - midi[a + j - direction]) < 1.0:
                    seg[j] = True
                    j += direction
        voiced[a:b] = seg

    # Bridge short holes: a tracker dropout inside a held vowel, not a consonant.
    max_hole = _frames(cfg.bridge_max_s, hop)
    runs = _runs(voiced)
    for (a0, b0), (a1, _b1) in zip(runs, runs[1:]):
        hole = a1 - b0
        if hole > max_hole:
            continue
        left, right = midi[b0 - 1], midi[a1]
        if not (np.isfinite(left) and np.isfinite(right)) or abs(left - right) > cfg.bridge_max_semitones:
            continue
        around = max(loud[b0 - 1], loud[a1])
        if around - loud[b0:a1].min() > cfg.bridge_max_dip_db:
            continue
        voiced[b0:a1] = True

    # Drop blips.
    min_run = _frames(cfg.min_run_s, hop)
    for a, b in _runs(voiced):
        if b - a < min_run:
            voiced[a:b] = False
    return voiced


def fill_pitch(midi: np.ndarray, voiced: np.ndarray) -> np.ndarray:
    """Pitch for every voiced frame: frames without a usable pitch are interpolated."""
    out = midi.copy()
    out[~voiced] = np.nan
    for a, b in _runs(voiced):
        seg = out[a:b]
        bad = ~np.isfinite(seg)
        if bad.all():
            continue
        if bad.any():
            x = np.arange(b - a)
            seg[bad] = np.interp(x[bad], x[~bad], seg[~bad])
            out[a:b] = seg
    return out


# --------------------------------------------------------------------------- 2. octave errors


def _running_median(x: np.ndarray, half: int) -> np.ndarray:
    """Centred running median over 2*half+1 frames (edges padded with the edge values)."""
    if len(x) == 0:
        return x.copy()
    padded = np.pad(x, half, mode="edge")
    windows = np.lib.stride_tricks.sliding_window_view(padded, 2 * half + 1)
    return np.median(windows, axis=1)


def fix_octave_jumps(midi: np.ndarray, voiced: np.ndarray, hop: float, cfg: SegmenterConfig) -> np.ndarray:
    """Fold frames that sit about an octave away from their local median back by 12."""
    out = midi.copy()
    half = max(1, _frames(cfg.octave_window_s, hop) // 2)
    for a, b in _runs(voiced):
        seg = out[a:b]
        if b - a < 3:
            continue
        for _ in range(2):  # a second pass catches errors that dominated the first median
            ref = _running_median(seg, half)
            d = seg - ref
            up = np.abs(d - 12.0) < cfg.octave_tolerance
            down = np.abs(d + 12.0) < cfg.octave_tolerance
            if not (up.any() or down.any()):
                break
            seg[up] -= 12.0
            seg[down] += 12.0
        out[a:b] = seg
    return out


# --------------------------------------------------------------------------- 3. pitch DP


def segment_run(midi: np.ndarray, weight: np.ndarray, note_cost: float, cfg: SegmenterConfig) -> list[_Seg]:
    """Piecewise-constant pitch levels for one voiced run (all frames voiced, pitch finite).

    Viterbi over candidate levels on a ``grid_step`` grid: staying on a level is free,
    starting a note costs ``note_cost``; each frame costs ``weight * min(|pitch - level|, cap)``.
    Returns segments relative to the run (frame 0 = first frame of the run).
    """
    n = len(midi)
    if n == 0:
        return []
    lo = np.floor(np.min(midi)) - 1.0
    hi = np.ceil(np.max(midi)) + 1.0
    grid = np.arange(lo, hi + cfg.grid_step / 2, cfg.grid_step)
    k = len(grid)
    cap = cfg.deviation_cap

    def emission(t: int) -> np.ndarray:
        return weight[t] * np.minimum(np.abs(grid - midi[t]), cap)

    started = np.zeros((n, k), dtype=bool)  # True: a note starts at t on this level
    prev_best = np.zeros(n, dtype=np.int64)  # argmin of the previous frame's costs
    v = emission(0)
    for t in range(1, n):
        j = int(np.argmin(v))
        start_cost = v[j] + note_cost
        prev_best[t] = j
        new = start_cost < v
        started[t] = new
        v = np.where(new, start_cost, v) + emission(t)

    # Backtrack.
    state = int(np.argmin(v))
    segs: list[_Seg] = []
    end = n
    for t in range(n - 1, 0, -1):
        if started[t, state]:
            segs.append(_Seg(a=t, b=end, level=float(grid[state])))
            end = t
            state = int(prev_best[t])
    segs.append(_Seg(a=0, b=end, level=float(grid[state])))
    segs.reverse()
    for left, right in zip(segs, segs[1:]):
        right.joined_left = left.b == right.a
    return segs


# --------------------------------------------------------------------------- 4/5. onsets


@dataclass
class OnsetCandidates:
    """Level valleys followed by a rise: where each attack starts, how strong it is."""

    index: np.ndarray  # frame where the attack starts (see onset_candidates)
    valley: np.ndarray  # frame of the level minimum before the attack
    rise: np.ndarray  # dB the level rises within rise_window after the valley
    depth: np.ndarray  # dB the valley lies below the maximum of the preceding rise_window


def onset_candidates(loud: np.ndarray, hop: float, cfg: SegmenterConfig) -> OnsetCandidates:
    """Find attacks in the level envelope.

    A candidate is a local minimum of the level (within ``valley_halfwidth`` frames) that is
    followed by a rise of at least ``onset_rise_db`` within ``rise_window_s``.  The attack is
    placed at the first frame from the valley on that comes within ``attack_db`` of the peak
    of the rise: right at a sharp valley, but past the flat floor of a slow attack out of
    silence or out of a long release (where the minimum itself would be too early).
    """
    n = len(loud)
    w = cfg.valley_halfwidth
    span = _frames(cfg.rise_window_s, hop)
    idx, valleys, rises, depths = [], [], [], []
    for i in range(1, n - 1):
        lo, hi = max(0, i - w), min(n, i + w + 1)
        if loud[i] > loud[lo:hi].min():
            continue
        # among equal minima keep the last (the rise starts after it)
        if i + 1 < hi and loud[i + 1] == loud[i]:
            continue
        after = loud[i + 1:min(n, i + 1 + span)]
        before = loud[max(0, i - span):i]
        if after.size == 0:
            continue
        peak = float(after.max())
        rise = peak - float(loud[i])
        if rise < cfg.onset_rise_db:
            continue
        k = i
        top = i + 1 + int(np.argmax(after))
        while k < top and loud[k] < peak - cfg.attack_db:
            k += 1
        idx.append(k)
        valleys.append(i)
        rises.append(rise)
        depths.append(float(before.max() - loud[i]) if before.size else 0.0)
    return OnsetCandidates(np.asarray(idx, dtype=np.int64), np.asarray(valleys, dtype=np.int64),
                           np.asarray(rises), np.asarray(depths))


def _confidence_dip_start(conf: np.ndarray, left: _Seg, b: int, lo: int, cfg: SegmenterConfig) -> int:
    """Start of the voicing-confidence dip that leads into a pitch change at ``b``.

    While one pitch hands over to the next (overlapping sound or a glide), the tracker is
    less sure of either; the dip starts about where the new note does.  Returns ``b`` when
    there is no dip.
    """
    # The confidence of the old note just before the hand-over window (its start may be shaky).
    body = conf[max(left.a, lo - 8):lo]
    ref = float(np.percentile(body, 75)) if body.size >= 3 else float(np.max(conf[lo:b + 1]))
    j = b
    while j - 1 >= lo and conf[j - 1] < ref - cfg.dip_conf:
        j -= 1
    return j


def refine_boundaries(segs: list[_Seg], onsets: OnsetCandidates, conf: np.ndarray, hop: float,
                      cfg: SegmenterConfig, min_frames: int) -> None:
    """Move each legato boundary between different pitches back to where the new note starts.

    The boundary from the pitch DP sits where the new pitch has taken over.  The new note
    starts earlier: at the attack after a level valley (a consonant or a re-attack) when
    there is one shortly before, otherwise at the start of the confidence dip of the
    hand-over (in place).
    """
    before = _frames(cfg.refine_before_s, hop)
    after = int(round(cfg.refine_after_s / hop))
    lag = cfg.refine_expected_lag_s / hop
    for left, right in zip(segs, segs[1:]):
        if not right.joined_left:
            continue
        if abs(right.level - left.level) < 0.5:
            continue
        b = right.a
        lo = max(left.a + min_frames, b - before)
        hi = min(right.b - min_frames, b + after)
        if hi < lo:
            continue
        sel = (onsets.index >= lo) & (onsets.index <= hi)
        best = -1
        if sel.any():
            cand = onsets.index[sel]
            # Prefer strong rises close to the expected lag of the pitch change behind the
            # onset (1 dB of rise is worth one frame of distance from it).
            score = onsets.rise[sel] - np.abs((b - cand) - lag)
            if score.max() >= 0.0:
                best = int(cand[int(np.argmax(score))])
        if best < 0:
            best = _confidence_dip_start(conf, left, b, max(lo, b - _frames(cfg.dip_max_s, hop)), cfg)
        left.b = best
        right.a = best


def reattacks(onsets: OnsetCandidates, conf: np.ndarray, cfg: SegmenterConfig) -> np.ndarray:
    """Which onset candidates start a new syllable even without a pitch change.

    Either a strong rise out of a valley (``reattack_rise_db``), or a moderate one
    (``articulation_rise_db``) where the voice also loses its periodicity in the valley: a
    consonant between two syllables lowers both the level and the tracker's confidence,
    while tremolo and vibrato only move the level.
    """
    if onsets.index.size == 0:
        return np.zeros(0, dtype=bool)
    deep = onsets.depth >= cfg.reattack_depth_db
    strong = onsets.rise >= cfg.reattack_rise_db
    n = len(conf)
    articulated = np.zeros(len(onsets.index), dtype=bool)
    for k, (v, rise) in enumerate(zip(onsets.valley.tolist(), onsets.rise.tolist())):
        if rise < cfg.articulation_rise_db:
            continue
        dip = float(np.min(conf[max(0, v - 2):min(n, v + 3)]))
        after = float(np.max(conf[v + 1:min(n, v + 6)])) if v + 1 < n else 0.0
        articulated[k] = dip < cfg.articulation_conf and after >= cfg.voiced_conf
    return deep & (strong | articulated)


def split_reattacks(segs: list[_Seg], onsets: OnsetCandidates, is_reattack: np.ndarray, min_frames: int,
                    cfg: SegmenterConfig) -> list[_Seg]:
    """Split notes at re-attacks (a repeated note at the same pitch, see :func:`reattacks`)."""
    cuts = onsets.index[is_reattack]
    out: list[_Seg] = []
    for s in segs:
        inner = cuts[(cuts >= s.a + min_frames) & (cuts <= s.b - min_frames)]
        if inner.size == 0:
            out.append(s)
            continue
        a = s.a
        first = True
        for c in inner.tolist():
            if c - a < min_frames:
                continue
            out.append(_Seg(a=a, b=c, level=s.level, pitch_a=max(a, s.pitch_a) if first else a,
                            joined_left=s.joined_left if first else True))
            a = c
            first = False
        out.append(_Seg(a=a, b=s.b, level=s.level, pitch_a=max(a, s.pitch_a) if first else a,
                        joined_left=s.joined_left if first else True, pitch_b=s.pitch_b))
    return out


# --------------------------------------------------------------------------- 6. clean-up


def _seg_pitch(seg: _Seg, midi: np.ndarray, hop: float, cfg: SegmenterConfig) -> float:
    """Median pitch of the note's own frames, skipping transition frames when the note is long enough."""
    a, b = seg.own_frames()
    trim = _frames(cfg.trim_edge_s, hop)
    if b - a > 3 * trim:
        a += trim
        b -= trim // 2 if trim > 1 else 0
    vals = midi[a:b]
    vals = vals[np.isfinite(vals)]
    if vals.size == 0:
        vals = midi[seg.a:seg.b]
        vals = vals[np.isfinite(vals)]
    return float(np.median(vals)) if vals.size else seg.level


def trim_release(seg: _Seg, loud: np.ndarray, min_frames: int, hop: float, cfg: SegmenterConfig) -> None:
    """Cut the release and reverb tail of a note (in place).

    The tail is the contiguous run of frames at the note's end that lie more than
    ``release_db`` below its level (the median over its frames).  It is cut where the level
    *falls fast* (at least ``release_rate_db_s``, measured over ``release_window_s``): the
    singer stopping, then the room or reverb decaying.  A decrescendo fades slowly and is
    still being sung, so a slow fade below the floor is kept, up to a fast fall within it
    (a decrescendo that ends with a release).  The note keeps at least ``min_frames`` frames.
    """
    n = seg.b - seg.a
    if n <= min_frames:
        return
    body = loud[seg.a:seg.b]
    floor = float(np.median(body)) - cfg.release_db
    k = seg.b
    while k - seg.a > min_frames and loud[k - 1] < floor:
        k -= 1
    if k == seg.b:
        return
    w = _frames(cfg.release_window_s, hop)
    min_drop = cfg.release_rate_db_s * w * hop
    # How fast the level fell into the tail: from the highest of the w frames before it.
    before = loud[max(seg.a, k - w):k]
    if before.size and float(before.max()) - float(loud[k]) >= min_drop * before.size / w:
        seg.b = k
        return
    # A slow fade: cut only where a fast fall starts later in the tail.
    tail = loud[k:seg.b]
    if tail.size > w:
        fall = tail[:-w] - tail[w:]
        hits = np.flatnonzero(fall >= min_drop)
        if hits.size:
            seg.b = max(seg.a + min_frames, k + int(hits[0]))


def _glide(seg: _Seg, midi: np.ndarray, hop: float, cfg: SegmenterConfig,
           max_s: float | None = None) -> tuple[float, float] | None:
    """(start pitch, end pitch) when the segment is a short, steady pitch movement, else None.

    Short means at most ``max_s`` (default ``glide_max_s``); steady means a straight line fits
    the pitch well (residual within 35 % of the travel) and travels at least
    ``glide_min_semitones``.
    """
    n = seg.b - seg.a
    if n < 2 or n * hop > (cfg.glide_max_s if max_s is None else max_s):
        return None
    y = midi[seg.a:seg.b]
    if not np.isfinite(y).all():
        return None
    x = np.arange(n, dtype=np.float64)
    slope, icept = np.polyfit(x, y, 1)
    fit = icept + slope * x
    travel = slope * (n - 1)
    resid = float(np.sqrt(np.mean((y - fit) ** 2)))
    if abs(travel) < cfg.glide_min_semitones or resid > 0.35 * abs(travel):
        return None
    return float(fit[0]), float(fit[-1])


def _keeps_sliding(y: np.ndarray, hop: float, cfg: SegmenterConfig) -> bool:
    """True when the pitch ``y`` (one glide piece, or a run of them) is a slide, not a short note.

    A slide moves steadily one way.  A short note entered or left with a glide holds its
    pitch for a while, often with vibrato or wobble, which :func:`_glide`'s loose line fit
    lets through.  Three tests, all required:

    * straight: the residual of a line fit is within ``slide_max_residual`` of the travel
      (glide-then-hold leaves a bend; wobble leaves scatter);
    * one direction: on the pitch smoothed over 3 frames, the movement against the overall
      direction is at most ``slide_max_backtrack`` of the travel;
    * no steady stretch: no run of frames within ``slide_hold_band`` lasts ``slide_hold_max_s``.
    """
    n = len(y)
    if n < 3 or not np.isfinite(y).all():
        return False
    x = np.arange(n, dtype=np.float64)
    slope, icept = np.polyfit(x, y, 1)
    travel = float(slope * (n - 1))
    if travel == 0.0:
        return False
    resid = float(np.sqrt(np.mean((y - (icept + slope * x)) ** 2)))
    if resid > cfg.slide_max_residual * abs(travel):
        return False
    steps = np.diff(_running_median(y, 1))
    back = float(np.sum(np.clip(-steps * np.sign(travel), 0.0, None)))
    if back > cfg.slide_max_backtrack * abs(travel):
        return False
    longest, lo = 0, 0
    for hi in range(n):
        while lo < hi and float(np.ptp(y[lo:hi + 1])) > cfg.slide_hold_band:
            lo += 1
        longest = max(longest, hi - lo + 1)
    return longest * hop < cfg.slide_hold_max_s


def _slides_between(first: float, last: float, from_note: float, to_note: float, cfg: SegmenterConfig) -> bool:
    """True when a slide from pitch ``first`` to ``last`` is a portamento between two notes.

    The interval between the previous note (``from_note``) and the next (``to_note``) is at
    least a semitone, the slide moves in its direction across a good part of it
    (``slide_min_coverage``) and stays within ``glide_join_semitones`` of the span.  A
    passing note sung with a little drift covers only a small part of the interval.
    """
    interval = to_note - from_note
    if abs(interval) < 1.0 or (last - first) * interval <= 0:
        return False
    if abs(last - first) < cfg.slide_min_coverage * abs(interval):
        return False
    tol = cfg.glide_join_semitones
    lo, hi = min(from_note, to_note) - tol, max(from_note, to_note) + tol
    return lo <= min(first, last) and max(first, last) <= hi


def absorb_glides(segs: list[_Seg], midi: np.ndarray, hop: float, cfg: SegmenterConfig) -> list[_Seg]:
    """Fold pitch slides into the note they lead into (a scoop or slide) or out of (a fall).

    The pitch DP sometimes pays for a separate note on a scoop or portamento; such a "note"
    never holds a pitch.  A slower slide reaches it as a staircase of such pieces, so
    contiguous pieces that keep sliding the same way are taken together.

    * A slide of short pieces (each up to ``glide_max_s``) that ends close to the next
      note's pitch joins that note (a scoop: the note starts where the slide does, the
      syllable began with it); one that starts at the previous note's pitch and moves away
      joins that note (a fall).
    * A slide between two notes that moves from the previous note's pitch towards the next
      one's (a portamento) joins the next note too; its pieces may be longer (up to
      ``slide_max_s``) because a slow slide gives the DP longer pieces.
    """
    tol = cfg.glide_join_semitones
    out: list[_Seg] = []
    i = 0
    while i < len(segs):
        s = segs[i]
        g = _glide(s, midi, hop, cfg, cfg.slide_max_s)
        if g is None:
            out.append(s)
            i += 1
            continue
        first = g[0]
        short = (s.b - s.a) * hop <= cfg.glide_max_s
        sliding = _keeps_sliding(midi[s.a:s.b], hop, cfg)
        # The run of contiguous pieces that keep sliding the same way (none holds a pitch).
        j, run_last, run_short = i + 1, g[1], short
        while sliding and j < len(segs) and segs[j].a == segs[j - 1].b:
            gj = _glide(segs[j], midi, hop, cfg, cfg.slide_max_s)
            if (gj is None or (gj[1] - gj[0]) * (run_last - first) <= 0
                    or not _keeps_sliding(midi[segs[j].a:segs[j].b], hop, cfg)
                    or not _keeps_sliding(midi[s.a:segs[j].b], hop, cfg)):
                break
            run_last = gj[1]
            run_short = run_short and (segs[j].b - segs[j].a) * hop <= cfg.glide_max_s
            j += 1
        # Try the whole run first, then this piece alone (whose scoop and fall rules need
        # no sliding test: a short piece must also end at, or start from, a neighbour's pitch).
        candidates = ([(j, run_last, run_short, True)] if j > i + 1 else []) + [(i + 1, g[1], short, sliding)]
        prev = out[-1] if out and out[-1].b == s.a else None
        for end, last, is_short, is_sliding in candidates:
            nxt = segs[end] if end < len(segs) and segs[end].a == segs[end - 1].b else None
            scoop = (is_short and nxt is not None and abs(last - nxt.level) <= tol
                     and abs(last - nxt.level) < abs(first - nxt.level))
            portamento = (is_sliding and nxt is not None and prev is not None
                          and _slides_between(first, last, prev.level, nxt.level, cfg))
            if scoop or portamento:
                nxt.a = s.a  # the note starts where the slide does
                nxt.joined_left = s.joined_left
                i = end
                break
            if (is_short and prev is not None and abs(first - prev.level) <= tol
                    and abs(last - prev.level) > abs(first - prev.level)):
                prev.pitch_b = min(prev.pitch_b, prev.b)  # its own pitch ends where the fall starts
                prev.b = segs[end - 1].b  # fall-off at the end of a note
                i = end
                break
        else:
            out.append(s)  # holds no slide between notes: keep it, look at the rest on their own
            i += 1
    return out


def postprocess(segs: list[_Seg], midi: np.ndarray, loud: np.ndarray, onsets: OnsetCandidates,
                is_reattack: np.ndarray, hop: float,
                cfg: SegmenterConfig) -> list[_Seg]:
    if not segs:
        return segs
    for s in segs:
        s.level = _seg_pitch(s, midi, hop, cfg)
    segs = absorb_glides(segs, midi, hop, cfg)

    # Note-level octave check: a short note an octave away from where its neighbours on
    # *both* sides agree (an excursion and back).  A leap at a phrase edge ("Some-where")
    # has neighbours on one side only and is kept.
    ctx = _frames(cfg.octave_context_s, hop)
    max_len = _frames(cfg.octave_note_max_s, hop)
    for i, s in enumerate(segs):
        if s.b - s.a > max_len:
            continue
        neigh = [o for j, o in enumerate(segs) if j != i and o.b > s.a - ctx and o.a < s.b + ctx]
        before = [o for o in neigh if o.b <= s.a]
        after = [o for o in neigh if o.a >= s.b]
        if not before or not after:
            continue
        weights = np.array([o.b - o.a for o in neigh], dtype=np.float64)
        levels = np.array([o.level for o in neigh])
        order = np.argsort(levels)
        cum = np.cumsum(weights[order])
        context = float(levels[order][np.searchsorted(cum, cum[-1] / 2)])
        d = s.level - context
        if abs(d) < 9.0:
            continue
        shifted = s.level - 12.0 * np.sign(d)
        # Only when every neighbour is closer to the folded pitch than to the observed one.
        if all(abs(shifted - o.level) + 3.0 < abs(s.level - o.level) for o in neigh):
            s.level = shifted
            midi[s.a:s.b] -= 12.0 * np.sign(d)

    # Merge same-pitch neighbours across tiny gaps (a dropout the voicing stage could not
    # bridge), but never across an articulation: a re-attack in or next to the gap, or a
    # level dip in it (the same test the voicing stage uses for bridging).
    strong = set(onsets.index[is_reattack].tolist())
    gap_max = int(round(cfg.merge_gap_s / hop))
    merged: list[_Seg] = [segs[0]]
    for s in segs[1:]:
        p = merged[-1]
        gap = s.a - p.b
        reattack = any(i in strong for i in range(p.b - 1, s.a + 2))
        dip = 0.0
        if gap > 0:
            dip = max(loud[p.b - 1], loud[s.a]) - float(np.min(loud[p.b:s.a]))
        if (0 <= gap <= gap_max and abs(s.level - p.level) < cfg.merge_max_semitones and not reattack
                and dip <= cfg.bridge_max_dip_db):
            total = (p.b - p.a) + (s.b - s.a)
            p.level = (p.level * (p.b - p.a) + s.level * (s.b - s.a)) / max(total, 1)
            p.b = s.b
            p.pitch_b = s.pitch_b
            continue
        merged.append(s)

    # End each note where its sound has died away: a release or reverb tail keeps the pitch
    # (and the tracker) going after the singer has stopped.
    min_frames = int(round(cfg.min_note_s / hop))
    if cfg.release_db > 0:
        for s in merged:
            trim_release(s, loud, min_frames, hop, cfg)

    # Drop very short notes.
    kept = [s for s in merged if s.b - s.a >= min_frames]
    for left, right in zip(kept, kept[1:]):
        right.joined_left = left.b == right.a
    return kept


# --------------------------------------------------------------------------- 7. description


def describe(seg: _Seg, midi: np.ndarray, conf: np.ndarray, loud: np.ndarray, level: float, hop: float,
             cfg: SegmenterConfig) -> tuple[float, float]:
    """(pitch, confidence) of a note."""
    pitch = _seg_pitch(seg, midi, hop, cfg)
    a, b = seg.a, seg.b
    own_a, own_b = seg.own_frames()
    vals = midi[own_a:own_b]
    vals = vals[np.isfinite(vals)]
    voicing = float(np.clip(np.mean(conf[a:b]), 0.0, 1.0)) if b > a else 0.0
    # Stability: the median absolute deviation from the note's pitch, in cents. Vibrato of
    # +-50 cents gives a MAD of ~35 cents and keeps most of the confidence.
    mad = float(np.median(np.abs(vals - pitch))) * 100.0 if vals.size else 100.0
    stability = float(np.clip(1.0 - max(0.0, mad - 30.0) / 120.0, 0.3, 1.0))
    # Level: notes far below the singing level are more likely bleed or breath.
    note_level = float(np.median(loud[a:b])) if b > a else -120.0
    level_factor = float(np.clip(1.0 - max(0.0, (level - note_level) - 12.0) / 24.0, 0.3, 1.0))
    # Length: very short notes are less certain.
    length = float(np.clip(((b - a) * hop) / 0.15, 0.4, 1.0))
    return pitch, round(voicing * stability * level_factor * (0.6 + 0.4 * length), 3)


# --------------------------------------------------------------------------- entry point


@dataclass
class SegmentResult:
    notes: list[Note]
    voiced: np.ndarray  # final voicing mask
    midi: np.ndarray  # cleaned pitch per frame (NaN where unvoiced), fractional MIDI


def segment_notes(hz: np.ndarray, conf: np.ndarray, loud_db: np.ndarray, hop_s: float, t0_s: float = 0.0,
                  cfg: SegmenterConfig | None = None) -> SegmentResult:
    """Segment an F0 track into notes.  See the module docstring for the method."""
    cfg = cfg or SegmenterConfig()
    hz = np.asarray(hz, dtype=np.float64)
    conf = np.clip(np.nan_to_num(np.asarray(conf, dtype=np.float64), nan=0.0), 0.0, 1.0)
    loud = np.nan_to_num(np.asarray(loud_db, dtype=np.float64), nan=-120.0, neginf=-120.0, posinf=0.0)
    if not (len(hz) == len(conf) == len(loud)):
        raise ValueError("hz, confidence and loudness must have the same length")
    if not hop_s > 0:
        raise ValueError("hop_s must be positive")
    n = len(hz)
    empty = SegmentResult([], np.zeros(n, dtype=bool), np.full(n, np.nan))
    if n == 0:
        return empty

    midi_raw = hz_to_midi(hz)
    voiced = voicing_mask(midi_raw, conf, loud, hop_s, cfg)
    if not voiced.any():
        return empty
    midi = fill_pitch(midi_raw, voiced)
    midi = fix_octave_jumps(midi, voiced, hop_s, cfg)
    level = singing_level(conf, loud, cfg) or float(np.max(loud))

    onsets = onset_candidates(loud, hop_s, cfg)
    note_cost = cfg.note_cost_s / hop_s
    min_frames = max(2, int(round(cfg.min_note_s / hop_s)))
    weight = np.maximum(conf, cfg.min_weight)

    segs: list[_Seg] = []
    for a, b in _runs(voiced):
        run = segment_run(midi[a:b], weight[a:b], note_cost, cfg)
        for s in run:
            s.a += a
            s.b += a
            s.pitch_a, s.pitch_b = s.a, s.b
        segs.extend(run)

    refine_boundaries(segs, onsets, conf, hop_s, cfg, min_frames)
    is_reattack = reattacks(onsets, conf, cfg)
    segs = split_reattacks(segs, onsets, is_reattack, min_frames, cfg)
    segs = postprocess(segs, midi, loud, onsets, is_reattack, hop_s, cfg)

    notes: list[Note] = []
    for s in segs:
        pitch, confidence = describe(s, midi, conf, loud, level, hop_s, cfg)
        # Frame i is centred on t0 + i*hop and stands for [t - hop/2, t + hop/2).
        start = t0_s + (s.a - 0.5) * hop_s
        end = t0_s + (s.b - 0.5) * hop_s
        notes.append(Note(start=max(t0_s, start), end=end, pitch=pitch, confidence=confidence, first=s.a, last=s.b))

    clean = np.where(voiced, midi, np.nan)
    return SegmentResult(notes=notes, voiced=voiced, midi=clean)
