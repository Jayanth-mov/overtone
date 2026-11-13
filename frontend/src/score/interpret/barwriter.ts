/**
 * Bar writer: turns a voice's notes (absolute ticks) into written beats per bar.
 *
 * Guarantees, for every bar of the grid (pickups included):
 *   - the written beats add up to the bar's length exactly;
 *   - notes are split at bar lines, at forced split points (chord changes) and
 *     wherever good notation practice wants the beat or beat group shown
 *     (e.g. an off-beat quarter becomes two tied eighths; a half note on beat 2
 *     of 4/4 becomes two tied quarters);
 *   - every written value is a plain or single-dotted note value, or a member
 *     of a triplet that stays inside one beat;
 *   - gaps are filled with rests that follow the same rules.
 *
 * Input notes must form one homophonic voice (notes that start together end
 * together and nothing overlaps a later onset); `arrange()` guarantees that.
 * The writer is defensive anyway: overlaps are clipped and positions that
 * cannot be notated are snapped to the nearest notatable one.
 */
import type { Bar, TimeSignature } from '../types';
import { levelAt, meterForLength, meterOf, virtualStart, type Meter } from './meter';

export interface WritableNote {
  tick: number;
  dur: number;
  midi: number;
}

export interface WrittenNote<N> {
  note: N;
  /** Tied from the same note in the previous written beat. */
  tie: boolean;
}

export interface WrittenBeat<N> {
  /** Absolute start tick of this written beat. */
  tick: number;
  /** Length in ticks. */
  ticks: number;
  /** Note value: 1 = whole, 2 = half, 4 = quarter, 8, 16, 32, 64. */
  value: number;
  /** 0 or 1. */
  dots: number;
  /** 3 for a triplet member, else 0. */
  tuplet: number;
  rest: boolean;
  notes: WrittenNote<N>[];
  /** True on the first written piece of a note event (where its attack, lyric and chord go). */
  attack: boolean;
  /** Index of the source event (see `groupEvents`), -1 for rests. */
  event: number;
}

export interface WrittenBar<N> {
  index: number;
  tick: number;
  ticks: number;
  pickup: boolean;
  /** Set when this bar needs its own time signature (an irregular, non-pickup bar). */
  timeSignature: TimeSignature | null;
  beats: WrittenBeat<N>[];
}

export interface NoteEvent<N> {
  tick: number;
  dur: number;
  notes: N[];
}

export interface WriteOptions {
  /** Absolute ticks where a written beat must start (chord changes, section starts). */
  splitAt?: number[];
}

// Plain and single-dotted note values, in ticks at PPQ 480.
const BINARY: { ticks: number; value: number; dots: number }[] = [
  { ticks: 2880, value: 1, dots: 1 },
  { ticks: 1920, value: 1, dots: 0 },
  { ticks: 1440, value: 2, dots: 1 },
  { ticks: 960, value: 2, dots: 0 },
  { ticks: 720, value: 4, dots: 1 },
  { ticks: 480, value: 4, dots: 0 },
  { ticks: 360, value: 8, dots: 1 },
  { ticks: 240, value: 8, dots: 0 },
  { ticks: 180, value: 16, dots: 1 },
  { ticks: 120, value: 16, dots: 0 },
  { ticks: 90, value: 32, dots: 1 },
  { ticks: 60, value: 32, dots: 0 },
  { ticks: 30, value: 64, dots: 0 },
];
const BINARY_BY_TICKS = new Map(BINARY.map((b) => [b.ticks, b]));
/** Finest binary position we notate (a 64th). */
const BINARY_GRID = 30;

/** Group notes into onset events (one per distinct tick). Overlaps with the next onset are clipped. */
export function groupEvents<N extends WritableNote>(notes: N[]): NoteEvent<N>[] {
  const sorted = notes.filter((n) => n.dur > 0).sort((a, b) => a.tick - b.tick || a.midi - b.midi);
  const events: NoteEvent<N>[] = [];
  for (const n of sorted) {
    const last = events[events.length - 1];
    if (last && last.tick === n.tick) {
      if (!last.notes.some((m) => m.midi === n.midi)) last.notes.push(n);
      last.dur = Math.max(last.dur, n.dur);
    } else {
      events.push({ tick: n.tick, dur: n.dur, notes: [n] });
    }
  }
  for (let i = 0; i + 1 < events.length; i++) {
    const room = events[i + 1].tick - events[i].tick;
    if (events[i].dur > room) events[i].dur = room;
  }
  return events;
}

interface Segment {
  s: number; // virtual bar offset
  e: number;
  event: number; // -1 = rest
  attack: boolean;
}

/** Write a voice into bars. `notes` may be any objects with tick/dur/midi; they come back in `WrittenNote.note`. */
export function writeBars<N extends WritableNote>(
  notes: N[],
  bars: Bar[],
  ts: TimeSignature,
  opts: WriteOptions = {},
): WrittenBar<N>[] {
  const baseMeter = meterOf(ts);
  const events = groupEvents(notes);
  const splitAt = [...new Set(opts.splitAt ?? [])].sort((a, b) => a - b);
  const out: WrittenBar<N>[] = [];
  let ei = 0;

  for (const bar of bars) {
    const barEnd = bar.tick + bar.ticks;
    let meter = baseMeter;
    let override: TimeSignature | null = null;
    if (bar.ticks !== baseMeter.barTicks && !(bar.pickup && bar.ticks < baseMeter.barTicks)) {
      const m = meterForLength(bar.ticks, baseMeter);
      meter = m.meter;
      override = m.ts;
    }
    const v0 = override ? 0 : virtualStart(bar, meter);
    const toV = (t: number) => t - bar.tick + v0;

    // 1. Segments: note events clipped to the bar, rests in the gaps.
    while (ei < events.length && events[ei].tick + events[ei].dur <= bar.tick) ei++;
    const segs: Segment[] = [];
    let cursor = v0;
    for (let k = ei; k < events.length && events[k].tick < barEnd; k++) {
      const ev = events[k];
      const s = toV(Math.max(ev.tick, bar.tick));
      const e = toV(Math.min(ev.tick + ev.dur, barEnd));
      if (e <= s) continue;
      if (s < cursor) continue; // defensive: overlapping input
      if (s > cursor) segs.push({ s: cursor, e: s, event: -1, attack: false });
      segs.push({ s, e, event: k, attack: ev.tick >= bar.tick });
      cursor = e;
    }
    if (cursor < v0 + bar.ticks) segs.push({ s: cursor, e: v0 + bar.ticks, event: -1, attack: false });

    // 2. Forced split points (chord changes).
    const forced = splitAt.filter((t) => t > bar.tick && t < barEnd).map(toV);
    let pieces = splitSegments(segs, forced);

    // 3. Make every position notatable: per pulse, binary or triplet.
    const tripletPulses = new Set<number>();
    pieces = regularize(pieces, meter, v0, v0 + bar.ticks, tripletPulses);
    if (tripletPulses.size > 0) {
      const edges: number[] = [];
      for (const p0 of tripletPulses) edges.push(p0, p0 + meter.pulseTicks);
      pieces = splitSegments(pieces, edges);
    }

    // 4. Split into written values.
    const beats: WrittenBeat<N>[] = [];
    for (const seg of pieces) {
      const p0 = Math.floor(seg.s / meter.pulseTicks) * meter.pulseTicks;
      const inTriplet = tripletPulses.has(p0) && seg.e <= p0 + meter.pulseTicks;
      const parts = inTriplet
        ? splitTriplet(seg.s, seg.e, meter.pulseTicks)
        : splitBinary(seg.s, seg.e, meter, seg.event < 0, v0, v0 + bar.ticks);
      parts.forEach((part, idx) => {
        const len = part.e - part.s;
        const val = inTriplet ? tripletValue(len, meter.pulseTicks) : BINARY_BY_TICKS.get(len);
        if (!val) throw new Error(`bar writer: no note value for ${len} ticks`);
        const attack = seg.event >= 0 && seg.attack && idx === 0;
        const ev = seg.event >= 0 ? events[seg.event] : null;
        beats.push({
          tick: bar.tick + part.s - v0,
          ticks: len,
          value: val.value,
          dots: val.dots,
          tuplet: inTriplet ? 3 : 0,
          rest: !ev,
          notes: ev ? ev.notes.map((note) => ({ note, tie: !attack })) : [],
          attack,
          event: seg.event,
        });
      });
    }
    out.push({ index: bar.index, tick: bar.tick, ticks: bar.ticks, pickup: bar.pickup, timeSignature: override, beats });
  }
  return out;
}

/** Split segments at the given virtual offsets; the second half of a note is not an attack. */
function splitSegments(segs: Segment[], points: number[]): Segment[] {
  if (points.length === 0) return segs;
  const pts = [...new Set(points)].sort((a, b) => a - b);
  const out: Segment[] = [];
  for (const seg of segs) {
    let cur = seg;
    for (const p of pts) {
      if (p > cur.s && p < cur.e) {
        out.push({ ...cur, e: p });
        cur = { ...cur, s: p, attack: false };
      }
    }
    out.push(cur);
  }
  return out;
}

/**
 * Snap segment boundaries so each pulse is either binary (64th grid) or a
 * triplet pulse (pulse/6 grid). Segments that collapse are dropped; adjacent
 * rests are merged. Fills `tripletPulses` with the virtual starts of triplet pulses.
 */
function regularize(segs: Segment[], meter: Meter, start: number, end: number, tripletPulses: Set<number>): Segment[] {
  const pulse = meter.pulseTicks;
  const tripletUnit = pulse / 6;
  const canTriplet = !meter.compound && Number.isInteger(tripletUnit) && tripletUnit >= 20;
  const bounds = new Set<number>();
  for (const s of segs) {
    bounds.add(s.s);
    bounds.add(s.e);
  }
  const snap = new Map<number, number>();
  const firstPulse = Math.floor(start / pulse) * pulse;
  for (let p0 = firstPulse; p0 < end; p0 += pulse) {
    const inner = [...bounds].filter((b) => b > p0 && b < p0 + pulse);
    if (inner.length === 0) continue;
    const binOk = (b: number) => (b - p0) % BINARY_GRID === 0;
    const triOk = (b: number) => canTriplet && ((b - p0) * 6) % pulse === 0;
    const triOnly = inner.filter((b) => triOk(b) && !binOk(b)).length;
    const binOnly = inner.filter((b) => binOk(b) && !triOk(b)).length;
    const triplet = canTriplet && triOnly > 0 && triOnly >= binOnly;
    if (triplet) tripletPulses.add(p0);
    // Off-grid positions in a binary pulse are snapped to 16ths when the rest
    // of the pulse is on 16ths (the score grid), else to 32nds.
    const coarse = inner.filter(binOk).every((b) => (b - p0) % 120 === 0) ? 120 : 60;
    for (const b of inner) {
      const unit = triplet ? tripletUnit : binOk(b) ? BINARY_GRID : coarse;
      let v = p0 + Math.round((b - p0) / unit) * unit;
      v = Math.max(Math.max(p0, start), Math.min(p0 + pulse, end, v));
      if (v !== b) snap.set(b, v);
    }
  }
  const out: Segment[] = [];
  for (const seg of segs) {
    const s = snap.get(seg.s) ?? seg.s;
    const e = snap.get(seg.e) ?? seg.e;
    if (e <= s) continue;
    const prev = out[out.length - 1];
    if (prev && prev.e > s) {
      // Snapping made two segments overlap: the earlier one yields.
      prev.e = s;
      if (prev.e <= prev.s) out.pop();
    }
    const last = out[out.length - 1];
    if (last && seg.event < 0 && last.event < 0 && last.e === s) last.e = e;
    else out.push({ ...seg, s, e });
  }
  // Close any gap a dropped segment left behind with a rest.
  const filled: Segment[] = [];
  let cursor = start;
  for (const seg of out) {
    if (seg.s > cursor) filled.push({ s: cursor, e: seg.s, event: -1, attack: false });
    filled.push(seg);
    cursor = seg.e;
  }
  if (cursor < end) filled.push({ s: cursor, e: end, event: -1, attack: false });
  return filled;
}

/**
 * Can [s, e) be written as one plain/dotted value without hiding the metre?
 * Rests are stricter in simple time: no dotted rests, and a rest longer than
 * a beat must start a beat group (a half rest on beat 1 or 3 of 4/4) — except
 * a rest that fills the whole bar.
 */
function acceptable(s: number, e: number, meter: Meter, rest = false, barStart = 0, barEnd = meter.barTicks): boolean {
  const len = e - s;
  const entry = BINARY_BY_TICKS.get(len);
  if (!entry) return false;
  if (len === 2880 && !(s === 0 && e === meter.barTicks)) return false;
  if (rest && !meter.compound && !(s === barStart && e === barEnd)) {
    if (entry.dots) return false;
    if (len > meter.pulseTicks && levelAt(s, meter) > 1) return false;
  }
  const startLevel = Math.min(levelAt(s, meter), 3);
  if (startLevel >= 3) {
    // Off-beat start: stay inside the pulse.
    return Math.floor(s / meter.pulseTicks) === Math.floor((e - 1) / meter.pulseTicks);
  }
  if (startLevel === 2) {
    // Starts on a pulse: may not cross a beat-group boundary.
    return !meter.groupBounds.some((g) => g > s && g < e);
  }
  return true;
}

/** Split [s, e) into written values, preferring breaks at the strongest metric positions. */
export function splitBinary(s: number, e: number, meter: Meter, rest = false, barStart = 0, barEnd = meter.barTicks): { s: number; e: number }[] {
  const ok = (a: number, b: number) => acceptable(a, b, meter, rest, barStart, barEnd);
  const out: { s: number; e: number }[] = [];
  let cur = s;
  let guard = 0;
  while (cur < e && guard++ < 256) {
    if (ok(cur, e)) {
      out.push({ s: cur, e });
      break;
    }
    let best: number | null = null;
    let bestLevel = Infinity;
    for (const v of BINARY) {
      const p = cur + v.ticks;
      if (p >= e || !ok(cur, p)) continue;
      const lvl = levelAt(p, meter);
      if (lvl < bestLevel || (lvl === bestLevel && best !== null && p > best)) {
        best = p;
        bestLevel = lvl;
      }
    }
    if (best === null) {
      // Not reachable for regularized input (all positions on the 64th grid); keep going safely.
      const step = Math.min(e - cur, BINARY_GRID);
      out.push({ s: cur, e: cur + step });
      cur += step;
      continue;
    }
    out.push({ s: cur, e: best });
    cur = best;
  }
  return out;
}

/** Triplet values available inside one pulse of `pulse` ticks: 2/3, 1/3, 1/2 (dotted) and 1/6 of the pulse. */
function tripletValue(len: number, pulse: number): { value: number; dots: number } | null {
  if (len >= pulse) return null;
  // A triplet member written as value V lasts 2/3 of V.
  const base = BINARY_BY_TICKS.get((len * 3) / 2);
  return base ? { value: base.value, dots: base.dots } : null;
}

function splitTriplet(s: number, e: number, pulse: number): { s: number; e: number }[] {
  const unit = pulse / 6;
  const lengths = [(pulse * 2) / 3, pulse / 3, unit, pulse / 2].filter((l) => tripletValue(l, pulse));
  const out: { s: number; e: number }[] = [];
  let cur = s;
  let guard = 0;
  while (cur < e && guard++ < 64) {
    const rest = e - cur;
    const len = lengths.find((l) => l <= rest && (cur + l === e || (cur + l) % unit === 0)) ?? Math.min(rest, unit);
    out.push({ s: cur, e: cur + len });
    cur += len;
  }
  return out;
}

/** Sum of written ticks per bar (for checks and tests). */
export function barSums<N>(bars: WrittenBar<N>[]): number[] {
  return bars.map((b) => b.beats.reduce((acc, bt) => acc + bt.ticks, 0));
}
