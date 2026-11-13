"""Grid: beats.json -> bars (docs/spec.md §6 step 1).

Steps, in order:

1. **Clean** the beat list: sort, drop non-finite and out-of-file beats, merge
   near-duplicates, remove spurious beats (intervals far shorter than the local
   median) and fill missed beats (intervals that are a multiple of it). The
   local median makes this robust to tempo drift.
2. **Tempo multiplier** (user quick-fix): ``2`` inserts a beat between every
   pair, ``0.5`` keeps every other beat (the parity that keeps most downbeats).
3. **Meter**: the most common number of beats between detected downbeats,
   folded into 2..7 (8 -> 4); ``beats_per_bar`` overrides it. Six beats per bar
   is 6/8 at fast beat rates and folds to 3/4 otherwise.
4. **Phase**: the bar-line phase that matches most detected downbeats, then
   rotated by ``downbeat_shift`` beats.
5. **Extend** the grid at the local tempo: forward past the end of the file,
   and backward only when music starts more than a quarter beat before the
   first detected beat, by just enough beats to reach it (how an undetected
   pickup is recovered). Silence before the first beat is pre-roll, not a bar:
   bar 1 is where the music's first downbeat is (the MIDI export turns the
   pre-roll into a lead-in so MIDI time stays audio time).
6. **Pickup**: beats before the first bar line form a short bar 0 (``pickup``).
7. **Bars**: contiguous, every bar ``numerator`` beats long except the pickup.
"""

from __future__ import annotations

import math
from collections import Counter
from dataclasses import dataclass, field

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

from ..schema import PPQ, Bar, TimeSignature

DUPLICATE_S = 0.04  # beats closer than this are one beat
SPURIOUS_RATIO = 0.6  # interval / local median below this -> a beat is spurious
MISSING_RATIO = 1.5  # interval / local median above this -> beats are missing
FALLBACK_BEAT_S = 0.5  # 120 BPM when no beats were detected
EARLY_MUSIC_BEATS = 0.25  # music this far before the first beat extends the grid back


@dataclass
class GridResult:
    bars: list[Bar]
    time_signature: TimeSignature
    tempo_bpm: float
    beat_ticks: int
    pickup_beats: int = 0
    downbeat_agreement: float | None = None
    corrections: int = 0
    detected: bool = True  # False when the grid is the 120 BPM fallback
    warnings: list[str] = field(default_factory=list)


def _local_median(iv: np.ndarray, half: int = 4) -> np.ndarray:
    if len(iv) == 0:
        return iv
    padded = np.pad(iv, half, mode="edge")
    return np.median(sliding_window_view(padded, 2 * half + 1), axis=1)


def _fmt_time(seconds: float) -> str:
    s = max(0.0, seconds)
    return f"{int(s // 60)}:{int(s % 60):02d}"


def clean_beats(beats: list[float], downbeats: list[float], duration_s: float) -> tuple[list[float], list[bool], int]:
    """Return (beat times, downbeat flags, number of corrections)."""
    hi = duration_s + 1.0 if duration_s > 0 else math.inf
    pts = sorted(float(b) for b in beats if math.isfinite(b) and -1.0 <= b <= hi)
    times: list[float] = []
    for b in pts:
        if times and b - times[-1] < DUPLICATE_S:
            continue
        times.append(b)
    flags = [False] * len(times)
    if len(times) < 2:
        return times, flags, 0

    def mark_downbeats() -> None:
        arr = np.asarray(times)
        med = _local_median(np.diff(arr))
        for d in downbeats:
            if not math.isfinite(d):
                continue
            i = int(np.argmin(np.abs(arr - d)))
            local = med[min(i, len(med) - 1)]
            if abs(arr[i] - d) <= max(0.07, 0.3 * local):
                flags[i] = True

    mark_downbeats()
    corrections = 0

    # Remove spurious beats, most irregular first.
    for _ in range(len(times)):
        if len(times) < 3:
            break
        arr = np.asarray(times)
        iv = np.diff(arr)
        med = _local_median(iv)
        ratio = iv / med
        i = int(np.argmin(ratio))
        if ratio[i] >= SPURIOUS_RATIO:
            break
        options: list[tuple[float, int]] = []
        # Option A: drop beat i (left end of the short interval).
        if i > 0:
            options.append((abs(math.log((arr[i + 1] - arr[i - 1]) / med[i])), i))
        else:
            options.append((abs(math.log(iv[1] / med[i])) if len(iv) > 1 else 0.0, 0))
        # Option B: drop beat i + 1 (right end).
        if i + 1 < len(arr) - 1:
            options.append((abs(math.log((arr[i + 2] - arr[i]) / med[i])), i + 1))
        else:
            options.append((abs(math.log(iv[i - 1] / med[i])) if i >= 1 else 0.0, i + 1))
        _, rm = min(options)
        if flags[rm]:
            neighbours = [j for j in (rm - 1, rm + 1) if 0 <= j < len(times)]
            keep = min(neighbours, key=lambda j: abs(times[j] - times[rm]))
            flags[keep] = True
        del times[rm]
        del flags[rm]
        corrections += 1

    # Fill missed beats: split long intervals evenly at the local tempo.
    arr = np.asarray(times)
    iv = np.diff(arr)
    med = _local_median(iv)
    out_t = [times[0]]
    out_f = [flags[0]]
    for i in range(len(iv)):
        r = iv[i] / med[i]
        k = int(math.floor(r + 0.5)) if r > MISSING_RATIO else 1
        if k > 1:
            step = iv[i] / k
            for j in range(1, k):
                out_t.append(times[i] + j * step)
                out_f.append(False)
            corrections += k - 1
        out_t.append(times[i + 1])
        out_f.append(flags[i + 1])
    return out_t, out_f, corrections


def apply_tempo_multiplier(times: list[float], flags: list[bool], multiplier: float) -> tuple[list[float], list[bool]]:
    if multiplier == 2 and len(times) >= 2:
        out_t: list[float] = []
        out_f: list[bool] = []
        for i, t in enumerate(times):
            out_t.append(t)
            out_f.append(flags[i])
            if i + 1 < len(times):
                out_t.append((t + times[i + 1]) / 2)
                out_f.append(False)
        return out_t, out_f
    if multiplier == 0.5 and len(times) >= 3:
        db = [i for i, f in enumerate(flags) if f]
        even = sum(1 for i in db if i % 2 == 0)
        odd = len(db) - even
        parity = 0 if even > odd else 1 if odd > even else (db[0] % 2 if db else 0)
        keep = list(range(parity, len(times), 2))
        return [times[i] for i in keep], [flags[i] for i in keep]
    return list(times), list(flags)


_METER_PREFERENCE = {4: 0, 3: 1, 2: 2, 6: 3, 5: 4, 7: 5}


def downbeat_period(flags: list[bool]) -> int | None:
    """Most common number of beats between detected downbeats (2..16); None when undetermined."""
    idx = [i for i, f in enumerate(flags) if f]
    counts = Counter(int(d) for d in np.diff(idx) if 2 <= d <= 16)
    if not counts:
        return None
    return max(counts, key=lambda d: (counts[d], -_METER_PREFERENCE.get(d, 10 + d)))


def choose_meter(flags: list[bool], multiplier: float, beat_bpm: float) -> int | None:
    """Most common beats-per-bar between detected downbeats; None when undetermined."""
    n = downbeat_period(flags)
    if n is None:
        return None
    while n > 7:
        if n % 2 == 0:
            n //= 2
        elif n % 3 == 0:
            n //= 3
        else:
            n = 4
    if multiplier == 0.5 and n == 2:
        n = 4  # halving a double-time grid: two old bars make one new bar
    if n == 6 and beat_bpm < 120:
        n = 3  # slow six-beat bars are two bars of 3/4, not 6/8
    return n


def denominator_for(numerator: int) -> int:
    return 8 if numerator in (6, 9, 12) else 4


def choose_phase(flags: list[bool], n: int) -> tuple[int, float | None]:
    """Bar-line phase (index of a bar start mod n) matching most downbeats."""
    idx = [i for i, f in enumerate(flags) if f]
    if not idx:
        return 0, None
    scores = [sum(1 for i in idx if (i - p) % n == 0) for p in range(n)]
    best = max(scores)
    candidates = [p for p in range(n) if scores[p] == best]
    first = idx[0] % n
    phase = first if first in candidates else candidates[0]
    return phase, best / len(idx)


def _median_interval(times: list[float]) -> float:
    if len(times) < 2:
        return FALLBACK_BEAT_S
    return float(np.median(np.diff(times)))


def build_grid(
    beats: list[float] | None,
    downbeats: list[float] | None,
    duration_s: float,
    *,
    tempo_multiplier: float = 1,
    beats_per_bar: int | None = None,
    downbeat_shift: int = 0,
    first_onset_s: float | None = None,
) -> GridResult:
    warnings: list[str] = []
    times, flags, corrections = clean_beats(list(beats or []), list(downbeats or []), duration_s)
    detected = len(times) >= 2
    if not detected:
        step = FALLBACK_BEAT_S / (tempo_multiplier or 1)
        horizon = max(duration_s, step)
        # Start the fallback grid where the music starts.
        origin = max(0.0, first_onset_s) if first_onset_s is not None and math.isfinite(first_onset_s) else 0.0
        times = [origin + i * step for i in range(int(math.ceil((horizon - origin) / step)) + 1)]
        flags = [False] * len(times)
        corrections = 0
        warnings.append(f"No beat grid was detected; using a steady {60 / step:.0f} BPM grid.")
    else:
        times, flags = apply_tempo_multiplier(times, flags, tempo_multiplier)

    detected_span = (times[0], times[-1])
    beat_s = _median_interval(times)
    beat_bpm = 60.0 / beat_s

    override = beats_per_bar if beats_per_bar is not None and 1 <= beats_per_bar <= 16 else None
    if beats_per_bar is not None and override is None:
        warnings.append(f"Ignored beats-per-bar override {beats_per_bar} (must be 1..16).")
    if override is not None:
        n = override
    else:
        meter = choose_meter(flags, tempo_multiplier, beat_bpm) if detected else None
        n = meter or 4
        if detected and meter is None:
            warnings.append("No usable downbeats were detected; assumed 4 beats per bar starting on the first beat.")
    den = denominator_for(n)

    phase, agreement = choose_phase(flags, n)
    if override is None and detected and tempo_multiplier == 0.5 and n == 4 and downbeat_period(flags) == 2:
        # Halving a double-time grid: two old bars make one new bar, so only every other
        # detected downbeat can fall on a bar line. Judge the fit on the old bar length.
        agreement = choose_phase(flags, 2)[1]
    if agreement is not None and sum(flags) >= 4 and agreement < 0.6 and override is None:
        warnings.append(
            f"Detected downbeats fit one {n}/{den} bar grid only {agreement:.0%} of the time; "
            "check the bar lines (shift downbeat / beats per bar).")
    phase = (phase + int(downbeat_shift)) % n

    # Extend backwards only to reach music that starts before the first beat, and only
    # by as many beats as needed for that onset to lie no more than EARLY_MUSIC_BEATS
    # before the grid (the quantizer puts it on the first beat). One more beat would
    # just add an empty beat to the pickup, often at a negative time.
    head = _median_interval(times[:9])
    if first_onset_s is not None and math.isfinite(first_onset_s):
        onset = max(first_onset_s, 0.0)
        early = (times[0] - onset) / head  # beats
        if early > EARLY_MUSIC_BEATS + 1e-9:
            k = int(math.ceil(early - EARLY_MUSIC_BEATS - 1e-9))
            times = [times[0] - j * head for j in range(k, 0, -1)] + times
            phase = (phase + k) % n

    # Beats before the first bar line form the pickup bar ("bar 0"), so bar 1 is
    # on the first detected downbeat. The grid (hence every tick) changes between
    # progressive rebuilds only if a later stage reveals music before the first
    # beat (see first_music_onset in builder.py).
    pickup = phase

    # Extend forwards to the end of the file, then complete the last bar.
    tail = _median_interval(times[-9:])
    horizon = max(duration_s, 0.0)
    while times[-1] < horizon - 1e-9:
        times.append(times[-1] + tail)
    while (len(times) - 1 - phase) % n != 0 or len(times) - 1 - phase < n:
        times.append(times[-1] + tail)

    if detected and duration_s > 0:
        gap = duration_s - detected_span[1]
        if gap > max(5.0, 0.1 * duration_s):
            warnings.append(f"No beats were detected after {_fmt_time(detected_span[1])}; "
                            "the grid continues at the last tempo.")
        lead = detected_span[0]
        if lead > max(5.0, 0.1 * duration_s):
            warnings.append(f"No beats were detected before {_fmt_time(lead)}; "
                            "the grid starts at the first tempo.")

    if corrections and detected and corrections > max(4, 0.05 * len(times)):
        warnings.append(f"Beat tracking looked unsteady: {corrections} beats were added or removed "
                        "to keep the grid regular.")

    beat_ticks = int(math.floor(PPQ * 4 / den + 0.5))
    rounded = [round(t, 6) for t in times]
    bars: list[Bar] = []
    tick = 0
    if pickup:
        bars.append(Bar(index=0, tick=0, ticks=pickup * beat_ticks, start_s=rounded[0], end_s=rounded[pickup],
                        beats_s=rounded[0:pickup], pickup=True))
        tick = pickup * beat_ticks
    i = phase
    while i + n <= len(rounded) - 1:
        bars.append(Bar(index=len(bars), tick=tick, ticks=n * beat_ticks, start_s=rounded[i],
                        end_s=rounded[i + n], beats_s=rounded[i:i + n], pickup=False))
        tick += n * beat_ticks
        i += n

    # Display tempo: median beat rate over the detected part of the grid.
    inside = [t for t in times if detected_span[0] - 1e-9 <= t <= detected_span[1] + 1e-9]
    tempo_bpm = round(60.0 / _median_interval(inside if len(inside) >= 2 else times), 2)
    if detected:
        local = 60.0 / np.diff(np.asarray(inside if len(inside) >= 3 else times))
        lo, hi = np.percentile(local, [10, 90])
        if hi / lo > 1.25:
            warnings.append(f"Tempo varies between about {lo:.0f} and {hi:.0f} BPM.")
        quarter_bpm = tempo_bpm * beat_ticks / PPQ
        if quarter_bpm < 55 or quarter_bpm > 200:
            warnings.append(f"Tempo {tempo_bpm:g} BPM is unusually {'slow' if quarter_bpm < 55 else 'fast'}; "
                            "if bars look twice too long or short, use the ½× / 2× tempo fix.")

    return GridResult(bars=bars, time_signature=TimeSignature(numerator=n, denominator=den), tempo_bpm=tempo_bpm,
                      beat_ticks=beat_ticks, pickup_beats=pickup, downbeat_agreement=agreement,
                      corrections=corrections, detected=detected, warnings=warnings)
