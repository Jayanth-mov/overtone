"""Part-specific clean-up of raw model notes (all times in seconds).

Everything here is deterministic and works on :class:`Note` lists.  The score builder still
quantizes to the beat grid later; this module only removes things that are wrong in seconds
already: harmonics reported as extra notes, overlapping bass notes, fragments of one held
note, notes in near-silent passages of a separated stem, more simultaneous notes than a
guitar has strings.
"""

from __future__ import annotations

import heapq
import math
from dataclasses import dataclass, replace

import numpy as np

from .audio import LevelTrack
from .basicpitch import MIDI_OFFSET, N_PITCHES, NoteEvent, Posteriorgram

# Intervals (semitones) from a fundamental to its 2nd..6th harmonics, rounded.
HARMONIC_INTERVALS = (12, 19, 24, 28, 31)


@dataclass
class Note:
    start: float
    end: float
    midi: int
    velocity: int = 80
    amplitude: float = 1.0  # model confidence over the note (Basic Pitch: mean frame activation)
    onset_strength: float = 1.0  # model onset activation at the start (0: no onset found)
    has_onset: bool = True

    @property
    def duration(self) -> float:
        return self.end - self.start


def from_events(events: list[NoteEvent], pg: Posteriorgram) -> list[Note]:
    return [Note(start=pg.time_of(e.start_frame), end=pg.time_of(e.end_frame), midi=e.midi,
                 amplitude=e.amplitude, onset_strength=e.onset_strength, has_onset=e.has_onset)
            for e in events]


def overlap(a: Note, b: Note) -> float:
    return min(a.end, b.end) - max(a.start, b.start)


# --------------------------------------------------------------------------- generic


def merge_fragments(notes: list[Note], max_gap_s: float, max_onset: float) -> list[Note]:
    """Join consecutive notes of one pitch when the gap is short and the second has no real onset.

    Frame-driven detection of held sounds (pads, strings, long bass notes with vibrato) breaks
    one note into several when the activation wobbles; a genuinely re-struck note shows an
    onset peak, so it is kept separate.
    """
    by_pitch: dict[int, list[Note]] = {}
    for n in sorted(notes, key=lambda n: (n.midi, n.start)):
        run = by_pitch.setdefault(n.midi, [])
        if run:
            prev = run[-1]
            gap = n.start - prev.end
            if gap <= max_gap_s and (not n.has_onset or n.onset_strength < max_onset):
                total = prev.duration + n.duration
                if total > 0:
                    prev.amplitude = (prev.amplitude * prev.duration + n.amplitude * n.duration) / total
                prev.end = max(prev.end, n.end)
                continue
        run.append(replace(n))
    return sorted((n for run in by_pitch.values() for n in run), key=lambda n: (n.start, n.midi))


def limit_polyphony(notes: list[Note], max_voices: int) -> list[Note]:
    """At most ``max_voices`` notes sound at once (a guitar has six strings).

    Whenever a note starts while ``max_voices`` notes are already sounding, the weakest of
    them (lowest amplitude; the newcomer included) is dropped if it is the newcomer, or cut
    short at the newcomer's onset otherwise.
    """
    out: list[Note] = []
    active: list[Note] = []
    for n in sorted(notes, key=lambda n: (n.start, n.midi)):
        active = [a for a in active if a.end > n.start + 1e-6]
        if len(active) >= max_voices:
            weakest = min([*active, n], key=lambda x: (x.amplitude, -x.start))
            if weakest is n:
                continue
            weakest.end = n.start
            active.remove(weakest)
        cur = replace(n)
        out.append(cur)
        active.append(cur)
    return [n for n in out if n.end > n.start]


def gate_by_level(notes: list[Note], level: LevelTrack, *, abs_floor_db: float, rel_range_db: float,
                  window: tuple[float, float] = (-0.02, 0.1)) -> tuple[list[Note], int]:
    """Drop notes whose onset falls in a (near-)silent passage of the stem.

    A separated stem carries faint residue of other instruments where its own instrument is
    silent.  Transkun normalizes each 16 s segment, so it happily transcribes that residue;
    Basic Pitch is less prone but not immune.  A note survives when the stem's loudest
    short-time level around its onset reaches both an absolute floor and a floor relative to
    the stem's loud passages (95th percentile of the non-silent frames).
    """
    if not notes:
        return notes, 0
    ref = level.percentile_db(95.0)
    floor = max(abs_floor_db, ref - rel_range_db)
    kept = [n for n in notes if level.peak_db(n.start + window[0], n.start + window[1]) >= floor]
    return kept, len(notes) - len(kept)


def assign_velocity(notes: list[Note], level: LevelTrack) -> None:
    """Velocity 1..127 from the stem's level at the onset, scaled by the model's confidence.

    Loudness: the loudest short-time level 30-90 ms after the onset (late enough that the
    analysis window no longer reaches back into the previous note), relative to the part's
    loud notes (95th percentile), mapped at 1.5 velocity steps per dB (0 dB -> 100).
    Confidence: a note the model is unsure about (low mean frame activation) is quieter, so
    downstream code that keeps only prominent notes, or plays them back, treats it as a ghost.
    """
    if not notes:
        return
    db = np.array([level.peak_db(n.start + 0.03, min(n.start + 0.09, max(n.end, n.start + 0.03))) for n in notes])
    ref = float(np.percentile(db, 95))
    for n, d in zip(notes, db):
        loud = 100.0 + 1.5 * (float(d) - ref)
        conf = 0.6 + 0.4 * min(1.0, max(0.0, n.amplitude) / 0.8)
        n.velocity = int(min(127, max(1, round(loud * conf))))


def finalize(notes: list[Note], duration_s: float, min_duration_s: float) -> list[Note]:
    """Clip to the file, drop invalid and too-short notes, sort by (start, pitch)."""
    out = []
    for n in notes:
        if not (math.isfinite(n.start) and math.isfinite(n.end)) or not 0 <= n.midi <= 127:
            continue
        start = max(0.0, n.start)
        end = min(duration_s, n.end) if duration_s > 0 else n.end
        if end - start < min_duration_s:
            continue
        out.append(replace(n, start=start, end=end, velocity=int(min(127, max(1, n.velocity)))))
    out.sort(key=lambda n: (n.start, n.midi, n.end))
    return out


# --------------------------------------------------------------------------- monophonic (bass)


def drop_harmonic_duplicates(notes: list[Note], *, onset_window_s: float = 0.08,
                             weak_fundamental_ratio: float = 0.4) -> list[Note]:
    """Remove notes that are harmonics (octave, 12th, 2 octaves...) of a simultaneous lower note.

    Basic Pitch often reports a bass note's 2nd and 4th harmonics as notes of their own with
    the same onset.  A pair counts as fundamental + harmonic when the interval is a harmonic
    one, the onsets are within ``onset_window_s`` (or the upper note lies inside the lower),
    and they overlap for at least half of the shorter note.  The upper note goes, unless the
    lower one is much weaker (then the lower one is the artefact, e.g. kick-drum bleed).  When
    the onsets are close the survivor keeps the earlier one; when the survivor has no
    confirmed onset of its own but the harmonic has, the survivor takes the harmonic's (a
    harmonic's onset is located more precisely than a low fundamental's).
    """
    notes = sorted((replace(n) for n in notes), key=lambda n: (n.start, n.midi))
    dead: set[int] = set()
    for i, a in enumerate(notes):
        if i in dead:
            continue
        for j in range(i + 1, len(notes)):
            b = notes[j]
            if b.start > a.end:
                break
            if j in dead or a.midi == b.midi:
                continue
            low, high = (a, b) if a.midi < b.midi else (b, a)
            if high.midi - low.midi not in HARMONIC_INTERVALS:
                continue
            ov = overlap(a, b)
            if ov < 0.5 * min(a.duration, b.duration):
                continue
            inside = high.start >= low.start - 0.03 and high.end <= low.end + 0.05
            if abs(a.start - b.start) > onset_window_s and not inside:
                continue
            if low.amplitude < weak_fundamental_ratio * high.amplitude:
                loser, winner = low, high
            else:
                loser, winner = high, low
            if loser.has_onset and not winner.has_onset:
                winner.start = loser.start
                winner.has_onset = True
                winner.onset_strength = loser.onset_strength
            elif abs(loser.start - winner.start) <= onset_window_s:
                winner.start = min(winner.start, loser.start)
                winner.onset_strength = max(winner.onset_strength, loser.onset_strength)
            dead.add(i if loser is a else j)
            if loser is a:
                break
    return [n for k, n in enumerate(notes) if k not in dead]


def drop_harmonic_ghosts(notes: list[Note], *, amplitude_ratio: float = 0.7, coverage: float = 0.8,
                         length_ratio: float = 0.5) -> list[Note]:
    """Polyphonic parts: drop short, weak notes that sit on a harmonic of a held note.

    Rich held sounds (pads, strings, organ) make the model fire briefly on their upper
    harmonics.  A note goes when another note at least twice as long (``length_ratio``),
    an octave / octave+fifth / two octaves... below it, covers ``coverage`` of its duration
    and is clearly stronger (the ghost's amplitude is below ``amplitude_ratio`` of it).
    Genuine octave doublings are as strong and as long as the note they double, so they stay.
    """
    out = []
    for n in notes:
        ghost = False
        for m in notes:
            if m is n or n.midi - m.midi not in HARMONIC_INTERVALS:
                continue
            if (n.duration <= length_ratio * m.duration and overlap(n, m) >= coverage * n.duration
                    and n.amplitude < amplitude_ratio * m.amplitude):
                ghost = True
                break
        if not ghost:
            out.append(n)
    return out


def extend_soft_starts(notes: list[Note], pg: Posteriorgram, *, low_threshold: float, max_s: float = 0.15) -> int:
    """Move the start of onset-less notes back to where their activation began to rise.

    Held sounds with a slow attack (pads, strings, organ swells) only cross the frame
    threshold 100-200 ms after they begin.  For notes without a confirmed onset, walk back
    from the start while the frame activation stays at or above ``low_threshold``
    (hysteresis), by at most ``max_s`` and never into an earlier note of the same pitch.
    Returns how many notes moved.
    """
    moved = 0
    prev_end: dict[int, float] = {}
    for n in sorted(notes, key=lambda n: (n.midi, n.start)):
        col = n.midi - MIDI_OFFSET
        limit = max(n.start - max_s, prev_end.get(n.midi, -np.inf), 0.0)
        prev_end[n.midi] = n.end
        if n.has_onset or not 0 <= col < N_PITCHES:
            continue
        k = int(np.searchsorted(pg.times, n.start, side="left"))
        start = n.start
        while k - 1 >= 0 and pg.times[k - 1] >= limit and pg.frames[k - 1, col] >= low_threshold:
            k -= 1
            start = float(pg.times[k])
        if start < n.start:
            n.start = start
            moved += 1
    return moved


def fix_octaves(notes: list[Note], pg: Posteriorgram, *, min_midi: int, ratio: float = 0.75,
                ring_s: float = 0.15) -> int:
    """Move a note down an octave when the model also hears its sub-octave nearly as strongly.

    When a low note's fundamental is weak (small speakers, a thin bass tone, a separation
    that thinned the lows) the model may only fire on the 2nd harmonic.  If the frame
    activation one octave below is at least ``ratio`` of the note's own, the lower octave is
    the better reading.  ``notes`` must be monophonic and sorted.  Two guards against an
    octave jump (E2 then E3) whose first note still rings: activations are compared over the
    later 60 % of the note only, and a note whose sub-octave is the pitch of a note that
    ended less than ``ring_s`` before it is left alone.  Returns how many notes moved.
    """
    moved = 0
    prev: Note | None = None
    for n in notes:
        low = n.midi - 12
        previous, prev = prev, n
        if low < min_midi:
            continue
        if previous is not None and previous.midi == low and n.start - previous.end < ring_s:
            continue
        a, b = np.searchsorted(pg.times, [n.start + 0.4 * n.duration, n.end])
        a, b = int(a), int(max(b, a + 1))
        own = float(pg.frames[a:b, n.midi - MIDI_OFFSET].mean()) if 0 <= n.midi - MIDI_OFFSET < N_PITCHES else 0.0
        sub = float(pg.frames[a:b, low - MIDI_OFFSET].mean()) if 0 <= low - MIDI_OFFSET < N_PITCHES else 0.0
        if own > 0 and sub >= ratio * own:
            n.midi = low
            moved += 1
    return moved


def refine_releases(notes: list[Note], level: LevelTrack, *, near_db: float = 3.0, drop_db: float = 8.0,
                    fall_s: float = 0.04, min_tail_s: float = 0.02, settle_s: float = 0.03, guard_s: float = 0.015,
                    min_duration_s: float = 0.05) -> int:
    """Monophonic parts: end each note where its sound is cut off, not where the next note starts.

    The model's frame activation lingers on low notes (long constant-Q kernels), and
    make_monophonic ends a note at the next onset, so a detached (staccato) line comes out
    legato.  A release shows in the stem's level as a fast drop that never recovers before
    the next note: after the last moment the level is within ``near_db`` of the note's
    sustain level (median of its first half), it must fall ``drop_db`` below sustain within
    ``fall_s`` and stay down for at least ``min_tail_s``.  Natural decay is far slower than
    that, and drum bleed recovers to the sustain level, so neither moves the end.  ``level``
    should be fine-grained (about 20 ms windows, 5 ms hop).  Returns how many notes changed.
    """
    moved = 0
    hop = level.hop_s
    db = level.db
    fall = max(1, int(round(fall_s / hop)))
    for n in notes:
        a = int(np.ceil((n.start + settle_s) / hop))
        b = min(int(np.floor((n.end - guard_s) / hop)), db.size - 1)
        if a < 0 or b - a < 4:
            continue
        seg = db[a:b + 1]
        sustain = float(np.median(seg[:max(3, seg.size // 2)]))
        near = np.flatnonzero(seg >= sustain - near_db)
        if near.size == 0:
            continue
        r = int(near[-1]) + 1  # first frame of the final quiet stretch
        if (seg.size - r) * hop < min_tail_s or seg[r:r + fall + 1].min() > sustain - drop_db:
            continue
        end = (a + r) * hop
        if end - n.start >= min_duration_s and end < n.end:
            n.end = end
            moved += 1
    return moved


def make_monophonic(notes: list[Note], *, simultaneous_s: float = 0.05, min_duration_s: float = 0.05,
                    outlast_s: float = 0.2) -> list[Note]:
    """One note at a time.

    * Notes starting within ``simultaneous_s`` of each other compete: the more confident one
      (mean activation; ties -> the lower pitch) wins.  Two of the same pitch are one note.
    * A note without an onset of its own (found from leftover frame energy) that starts while
      another note sounds is usually an artefact of that note and is dropped.  When it outlasts
      the sounding note by at least ``outlast_s`` and is not on one of its harmonics, it is the
      next note whose attack the model did not mark (a soft attack, a slide, a legato change,
      or the low note's activation lingering past the change): it is kept from the moment the
      sounding note ends.
    * Otherwise a new note ends the sounding one (legato), and anything left shorter than
      ``min_duration_s`` is dropped.
    """
    def outlasts(n: Note, last: Note) -> bool:
        return n.end - last.end >= outlast_s and n.midi - last.midi not in HARMONIC_INTERVALS

    # A heap rather than one sorted pass: an onset-less note that outlasts the sounding one is
    # deferred to that note's end and must be ordered after every note that starts before then.
    pending = [(n.start, n.midi, i, n) for i, n in enumerate(replace(n) for n in notes)]
    heapq.heapify(pending)
    deferred: dict[int, float] = {}  # index -> the note's original start
    out: list[Note] = []
    while pending:
        _, _, i, n = heapq.heappop(pending)
        if i in deferred:
            last = out[-1] if out else None
            if last is not None and last.end > n.start:  # a newer note covers it again
                if outlasts(n, last):
                    n.start = last.end
                    heapq.heappush(pending, (n.start, n.midi, i, n))
                else:
                    del deferred[i]
                continue
            # It takes over as soon as nothing else sounds (it has been sounding all along).
            n.start = max(deferred.pop(i), last.end if last is not None else -math.inf)
            out.append(n)
            continue
        if out and n.start < out[-1].end:
            last = out[-1]
            if n.start - last.start <= simultaneous_s:
                if n.midi == last.midi:  # one note reported twice (e.g. both snapped to one transient)
                    last.end = max(last.end, n.end)
                    last.amplitude = max(last.amplitude, n.amplitude)
                    last.onset_strength = max(last.onset_strength, n.onset_strength)
                    last.has_onset = last.has_onset or n.has_onset
                elif (n.amplitude, -n.midi) > (last.amplitude, -last.midi):
                    n.start = min(n.start, last.start)
                    out[-1] = n
                continue
            if not n.has_onset:
                if outlasts(n, last):
                    deferred[i] = n.start
                    n.start = last.end
                    heapq.heappush(pending, (n.start, n.midi, i, n))
                continue
            last.end = n.start
            if last.duration < min_duration_s:
                out.pop()
        out.append(n)
    return [n for n in out if n.duration >= min_duration_s]
