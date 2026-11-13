"""Melody: melody.json notes -> quantized MelodyNote list (docs/spec.md §6 step 4).

1. Drop invalid notes, notes outside a singing range and notes below the
   confidence floor; measure each note's average deviation (cents) from the f0
   track.
2. Merge fragments of one sung note: same pitch, a tiny gap (voicing dropout)
   and no lyric word starting in between (that would be a re-articulation).
3. Drop notes shorter than half a 16th at the local tempo.
4. Repair isolated octave jumps that both neighbours contradict, and harmonic
   (octave + fifth) errors that also land outside the key.
5. Quantize onsets to the grid (16ths; 8th-triplets per beat where clearly
   better), push or drop colliding onsets, close consonant gaps (shorter than a
   dotted 16th or 0.12 s), snap ends with a bias towards later positions
   (releases come early), and cut each note at the next onset so the voice
   never overlaps. Every note lasts at least one grid step.
"""

from __future__ import annotations

import bisect
import math
from dataclasses import dataclass

import numpy as np

from ..schema import MelodyFile, MelodyNote
from .quantize import Quantizer
from .theory import Key
from .timemap import TimeMap

CONFIDENCE_FLOOR = 0.3
MIN_MIDI, MAX_MIDI = 28, 100  # E1..E7, beyond any singing voice
FRAGMENT_GAP_S = 0.035  # same-pitch notes closer than this (a voicing dropout) are one note ...
WORD_GUARD_S = 0.12  # ... unless a lyric word starts within this of the gap
MIN_NOTE_SIXTEENTHS = 0.5  # shorter notes are artefacts
MIN_NOTE_S = 0.04
LEGATO_TICKS = 180  # raw gaps shorter than a dotted 16th ...
LEGATO_S = 0.12  # ... or than this are consonants or breaths, not rests
END_BIAS = 0.25  # singers release early: snap ends as if this share of a step later
OCTAVE_JUMP = 10  # semitones from both neighbours that make a note suspect
NEIGHBOUR_S = 1.5  # neighbours must be this close in time to vote


@dataclass
class _Note:
    start: float
    end: float
    midi: int
    confidence: float
    cents: float

    @property
    def dur(self) -> float:
        return self.end - self.start


@dataclass
class MelodyStats:
    raw: int = 0
    low_confidence: int = 0
    merged: int = 0
    too_short: int = 0
    octave_fixes: int = 0
    collisions: int = 0


def _f0_cents(melody: MelodyFile, notes: list[_Note]) -> None:
    """Average deviation (cents) of each note from its semitone, from the f0 track."""
    f0 = melody.f0
    if f0.hop_s <= 0 or not f0.hz:
        return
    hz = np.asarray(f0.hz, dtype=float)
    conf = np.asarray(f0.confidence, dtype=float) if len(f0.confidence) == len(f0.hz) else np.ones_like(hz)
    for n in notes:
        k0 = max(0, int(math.ceil((n.start - f0.t0_s) / f0.hop_s)))
        k1 = min(len(hz), int(math.floor((n.end - f0.t0_s) / f0.hop_s)) + 1)
        if k1 - k0 < 3:
            continue
        seg = hz[k0:k1]
        ok = (seg > 0) & (conf[k0:k1] >= 0.5)
        if ok.sum() < 3:
            continue
        semis = 69 + 12 * np.log2(seg[ok] / 440.0) - n.midi
        semis = (semis + 6) % 12 - 6  # fold octave errors in the f0 track
        semis = semis[np.abs(semis) <= 1.0]  # ignore glides into the note
        if len(semis) >= 3:
            n.cents = float(np.mean(semis) * 100)


def prepare_notes(melody: MelodyFile | None, stats: MelodyStats) -> list[_Note]:
    if melody is None:
        return []
    out: list[_Note] = []
    for r in melody.notes:
        if not (math.isfinite(r.start) and math.isfinite(r.end)) or r.end <= r.start:
            continue
        stats.raw += 1
        if not (MIN_MIDI <= r.midi <= MAX_MIDI):
            continue
        conf = r.confidence if math.isfinite(r.confidence) else 0.0
        if conf < CONFIDENCE_FLOOR:
            stats.low_confidence += 1
            continue
        cents = (r.pitch - r.midi) * 100 if math.isfinite(r.pitch) and abs(r.pitch - r.midi) < 1.0 else 0.0
        out.append(_Note(r.start, r.end, int(r.midi), min(conf, 1.0), cents))
    out.sort(key=lambda n: (n.start, n.end))
    _f0_cents(melody, out)
    return out


def merge_fragments(notes: list[_Note], word_starts: list[float], stats: MelodyStats) -> list[_Note]:
    out: list[_Note] = []
    for n in notes:
        if out:
            p = out[-1]
            gap = n.start - p.end
            if n.midi == p.midi and gap < FRAGMENT_GAP_S:
                lo = bisect.bisect_left(word_starts, min(p.end, n.start) - WORD_GUARD_S)
                hi = bisect.bisect_right(word_starts, max(p.end, n.start) + WORD_GUARD_S)
                if hi == lo:  # no word starts here: one sung note
                    w1, w2 = p.dur, n.dur
                    p.cents = (p.cents * w1 + n.cents * w2) / (w1 + w2)
                    p.confidence = (p.confidence * w1 + n.confidence * w2) / (w1 + w2)
                    p.end = max(p.end, n.end)
                    stats.merged += 1
                    continue
        out.append(n)
    return out


def drop_short(notes: list[_Note], tm: TimeMap, stats: MelodyStats) -> list[_Note]:
    out = []
    for n in notes:
        sixteenth_s = tm.seconds_per_tick(n.start) * tm.ppq / 4
        if n.dur < max(MIN_NOTE_S, MIN_NOTE_SIXTEENTHS * sixteenth_s):
            stats.too_short += 1
            continue
        out.append(n)
    return out


def repair_octaves(notes: list[_Note], key: Key | None, stats: MelodyStats) -> None:
    """Shift notes that jump away from *both* neighbours by about an octave (or an
    octave and a fifth, when the note is also outside the key)."""
    for i in range(1, len(notes) - 1):
        n, prev, nxt = notes[i], notes[i - 1], notes[i + 1]
        if n.start - prev.end > NEIGHBOUR_S or nxt.start - n.end > NEIGHBOUR_S:
            continue
        dp, dn = n.midi - prev.midi, n.midi - nxt.midi
        if abs(dp) < OCTAVE_JUMP or abs(dn) < OCTAVE_JUMP or (dp > 0) != (dn > 0):
            continue
        shifts = [-24, -12, 12, 24]
        if key is not None and not key.contains_pc(n.midi % 12):
            shifts += [-19, 19]
        best = None
        for s in shifts:
            cand = n.midi + s
            in_key = key is not None and key.contains_pc(cand % 12)
            if abs(s) == 19 and not in_key:
                continue
            worst = max(abs(cand - prev.midi), abs(cand - nxt.midi))
            rank = (0 if in_key else 1, worst)  # the key decides between near candidates
            if worst <= 7 and (best is None or rank < best[0]):
                best = (rank, cand)
        if best is not None and MIN_MIDI <= best[1] <= MAX_MIDI:
            n.midi = best[1]
            stats.octave_fixes += 1


def quantize(notes: list[_Note], tm: TimeMap, quant: Quantizer, stats: MelodyStats) -> list[MelodyNote]:
    if not notes:
        return []
    on_t = tm.seconds_to_ticks([n.start for n in notes])
    off_t = tm.seconds_to_ticks([n.end for n in notes])
    quant.choose_triplets(on_t.tolist())
    items = sorted(
        ((quant.snap(float(a)), float(a), float(b), n) for a, b, n in zip(on_t, off_t, notes)),
        key=lambda x: (x[0], x[1]),
    )
    total = quant.total_ticks
    placed: list[list] = []  # [onset, raw_on, raw_off, note]
    for on, raw_on, raw_off, n in items:
        if on >= total:
            stats.collisions += 1
            continue
        if placed and on <= placed[-1][0]:
            prev = placed[-1]
            pushed = quant.next_position(prev[0])
            if pushed < total and pushed < quant.snap(raw_off) and pushed - raw_on <= quant.grid_at(prev[0]):
                on = pushed
            else:
                stats.collisions += 1
                if n.dur * n.confidence > prev[3].dur * prev[3].confidence:
                    placed[-1] = [prev[0], raw_on, raw_off, n]
                continue
        placed.append([on, raw_on, raw_off, n])

    out: list[MelodyNote] = []
    for i, (on, _raw_on, raw_off, n) in enumerate(placed):
        next_on = placed[i + 1][0] if i + 1 < len(placed) else total
        end = quant.snap(raw_off + END_BIAS * quant.grid_at(raw_off))
        if i + 1 < len(placed):
            gap_ticks = next_on - raw_off
            gap_s = placed[i + 1][3].start - n.end
            if gap_ticks < LEGATO_TICKS or gap_s < LEGATO_S:
                end = next_on
        end = min(max(end, quant.next_position(on)), next_on)
        if end <= on:
            continue
        out.append(MelodyNote(
            tick=on, dur=end - on, midi=n.midi, start_s=round(n.start, 6), end_s=round(n.end, 6),
            cents=round(float(np.clip(n.cents, -100, 100)), 1), lyric=None,
            confidence=round(n.confidence, 3)))
    return out


def build_melody(melody: MelodyFile | None, tm: TimeMap, quant: Quantizer, key: Key | None,
                 word_starts: list[float], duration_s: float) -> tuple[list[MelodyNote], list[str], MelodyStats]:
    stats = MelodyStats()
    notes = prepare_notes(melody, stats)
    notes = merge_fragments(notes, sorted(word_starts), stats)
    notes = drop_short(notes, tm, stats)
    repair_octaves(notes, key, stats)
    out = quantize(notes, tm, quant, stats)
    warnings: list[str] = []
    if melody is not None:
        if stats.raw and stats.low_confidence > 0.3 * stats.raw:
            warnings.append(f"{stats.low_confidence / stats.raw:.0%} of the detected vocal notes were dropped "
                            "for low confidence.")
        if len(out) < 10 and duration_s > 30:
            warnings.append(f"Only {len(out)} vocal notes were found; the song may be instrumental "
                            "or the vocal stem is weak.")
        if out and stats.octave_fixes > max(3, 0.05 * len(out)):
            warnings.append(f"Corrected {stats.octave_fixes} octave jumps in the vocal melody.")
    return out, warnings, stats
