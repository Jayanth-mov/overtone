/**
 * Rhythm simplification for the difficulty levels: snap notes to a level's
 * grid (8ths for easy, 16ths for medium), keep triplets only where the score
 * has them clearly (full), and turn a list of notes into one clean voice.
 *
 * All functions return new note objects; inputs are never mutated.
 */
import type { Bar } from '../types';
import { barIndexAt, gridEnd, snapTick, virtualStart, type Meter } from './meter';
import type { ArrNote } from './types';

/** Join the lyrics of notes that were merged into one ("hap-" + "py" → "happy"). */
export function mergeLyrics(a: string | null | undefined, b: string | null | undefined): string | null {
  const x = a ?? null;
  const y = b ?? null;
  if (!y || y === '_') return x;
  if (!x || x === '_') return y;
  if (x.endsWith('-')) return x.slice(0, -1) + y;
  return `${x} ${y}`;
}

/**
 * One note at a time: notes are snapped to `unit` (null = keep positions),
 * notes landing on the same onset are merged (the longest wins, lyrics are
 * joined) and each note ends at the latest at the next onset.
 */
export function monophonic(notes: ArrNote[], unit: number | null, bars: Bar[], meter: Meter): ArrNote[] {
  const end = bars.length ? gridEnd(bars) : Infinity;
  const snap = (t: number) => (unit ? snapTick(t, unit, bars, meter) : t);
  const sorted = [...notes].filter((n) => n.dur > 0 && n.tick < end).sort((a, b) => a.tick - b.tick || b.dur - a.dur);
  const groups: { tick: number; members: ArrNote[] }[] = [];
  for (const n of sorted) {
    const t = snap(n.tick);
    const last = groups[groups.length - 1];
    if (last && last.tick === t) last.members.push(n);
    else if (last && t < last.tick) last.members.push(n); // snapping can only move backwards by < unit
    else groups.push({ tick: t, members: [n] });
  }
  const out: ArrNote[] = [];
  groups.forEach((g, i) => {
    const keep = g.members.reduce((best, n) => (n.dur > best.dur ? n : best), g.members[0]);
    let lyric: string | null = null;
    for (const m of g.members) lyric = mergeLyrics(lyric, m.lyric ?? null);
    const lastEnd = Math.max(...g.members.map((m) => m.tick + m.dur));
    const nextTick = i + 1 < groups.length ? groups[i + 1].tick : end;
    let e = Math.min(snap(lastEnd), nextTick, end);
    if (e <= g.tick) e = Math.min(g.tick + (unit ?? 1), nextTick, end);
    if (e <= g.tick) return;
    out.push({
      ...keep,
      tick: g.tick,
      dur: e - g.tick,
      lyric: keep.lyric === undefined && lyric === null ? keep.lyric : lyric,
      start_s: Math.min(...g.members.map((m) => m.start_s)),
      end_s: Math.max(...g.members.map((m) => m.end_s)),
    });
  });
  return out;
}

/**
 * Homophonic voice: notes snapped to `unit` (null = keep), notes sharing an
 * onset become one chord with one duration, and chords end at the latest at
 * the next onset. Duplicate pitches in a chord are removed.
 */
export function homophonic(notes: ArrNote[], unit: number | null, bars: Bar[], meter: Meter): ArrNote[] {
  const end = bars.length ? gridEnd(bars) : Infinity;
  const snap = (t: number) => (unit ? snapTick(t, unit, bars, meter) : t);
  const byTick = new Map<number, ArrNote[]>();
  for (const n of notes) {
    if (n.dur <= 0 || n.tick >= end) continue;
    const t = snap(n.tick);
    const list = byTick.get(t) ?? [];
    list.push(n);
    byTick.set(t, list);
  }
  const ticks = [...byTick.keys()].sort((a, b) => a - b);
  const out: ArrNote[] = [];
  ticks.forEach((t, i) => {
    const members = byTick.get(t)!;
    const nextTick = i + 1 < ticks.length ? ticks[i + 1] : end;
    const lastEnd = Math.max(...members.map((m) => m.tick + m.dur));
    let e = Math.min(snap(lastEnd), nextTick, end);
    if (e <= t) e = Math.min(t + (unit ?? 1), nextTick, end);
    if (e <= t) return;
    const seen = new Map<number, ArrNote>();
    for (const m of members) {
      const prev = seen.get(m.midi);
      if (!prev || m.velocity > prev.velocity) seen.set(m.midi, m);
    }
    for (const m of [...seen.values()].sort((a, b) => a.midi - b.midi)) out.push({ ...m, tick: t, dur: e - t });
  });
  return out;
}

/**
 * Make every beat either binary or triplet (as the bar writer needs) by
 * snapping note boundaries that mix both inside one pulse. Used for the
 * "as transcribed" levels, where the score grid may hold 8th-note triplets.
 */
export function regularizeTriplets(notes: ArrNote[], bars: Bar[], meter: Meter): ArrNote[] {
  if (bars.length === 0 || meter.compound) return notes;
  const pulse = meter.pulseTicks;
  const tripletUnit = pulse / 6;
  if (!Number.isInteger(tripletUnit)) return notes;
  // Collect boundaries per (bar, pulse window).
  const windows = new Map<string, { p0abs: number; bounds: Set<number> }>();
  const add = (t: number) => {
    const bi = barIndexAt(bars, t);
    const bar = bars[bi];
    const v = t - bar.tick + virtualStart(bar, meter);
    const p0 = Math.floor(v / pulse) * pulse;
    if (v === p0) return; // on the pulse: fine either way
    const key = `${bi}:${p0}`;
    const w = windows.get(key) ?? { p0abs: bar.tick + p0 - virtualStart(bar, meter), bounds: new Set<number>() };
    w.bounds.add(t);
    windows.set(key, w);
  };
  for (const n of notes) {
    add(n.tick);
    add(n.tick + n.dur);
  }
  const snapMap = new Map<number, number>();
  for (const { p0abs, bounds } of windows.values()) {
    const inner = [...bounds];
    const binOk = (b: number) => (b - p0abs) % 30 === 0;
    const triOk = (b: number) => ((b - p0abs) * 6) % pulse === 0;
    const triOnly = inner.filter((b) => triOk(b) && !binOk(b)).length;
    const binOnly = inner.filter((b) => binOk(b) && !triOk(b)).length;
    const unit = triOnly > 0 && triOnly >= binOnly ? tripletUnit : 120;
    for (const b of inner) {
      const ok = unit === tripletUnit ? triOk(b) : binOk(b);
      if (ok) continue;
      snapMap.set(b, p0abs + Math.round((b - p0abs) / unit) * unit);
    }
  }
  if (snapMap.size === 0) return notes;
  return notes
    .map((n) => {
      const s = snapMap.get(n.tick) ?? n.tick;
      const e = snapMap.get(n.tick + n.dur) ?? n.tick + n.dur;
      return { ...n, tick: s, dur: e - s };
    })
    .filter((n) => n.dur > 0);
}

/**
 * Split a time span into consecutive pieces at bar lines (a chord held over a
 * bar line is re-struck in the next bar by the generated accompaniments).
 */
export function splitAtBars(tick: number, dur: number, bars: Bar[]): { tick: number; dur: number; bar: number }[] {
  const out: { tick: number; dur: number; bar: number }[] = [];
  if (bars.length === 0 || dur <= 0) return out;
  const end = Math.min(tick + dur, gridEnd(bars));
  let t = Math.max(tick, bars[0].tick);
  while (t < end) {
    const bi = barIndexAt(bars, t);
    const bar = bars[bi];
    const e = Math.min(end, bar.tick + bar.ticks);
    if (e <= t) break;
    out.push({ tick: t, dur: e - t, bar: bi });
    t = e;
  }
  return out;
}

/** Pulse starts (absolute ticks) inside [tick, tick + dur), including `tick` itself. */
export function pulseStarts(tick: number, dur: number, bars: Bar[], meter: Meter): number[] {
  const out = [tick];
  for (const piece of splitAtBars(tick, dur, bars)) {
    const bar = bars[piece.bar];
    const v0 = virtualStart(bar, meter);
    const first = Math.ceil((piece.tick - bar.tick + v0) / meter.pulseTicks) * meter.pulseTicks;
    for (let v = first; v < piece.tick + piece.dur - bar.tick + v0; v += meter.pulseTicks) {
      const abs = bar.tick + v - v0;
      if (abs > tick) out.push(abs);
    }
    if (piece.tick > tick && !out.includes(piece.tick)) out.push(piece.tick);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/** Beat-group starts (bar lines and group bounds) inside [tick, tick + dur), including `tick`. */
export function groupStarts(tick: number, dur: number, bars: Bar[], meter: Meter): number[] {
  const out = [tick];
  for (const piece of splitAtBars(tick, dur, bars)) {
    const bar = bars[piece.bar];
    const v0 = virtualStart(bar, meter);
    const marks = [0, ...meter.groupBounds];
    for (const m of marks) {
      const abs = bar.tick + m - v0;
      if (abs > tick && abs >= piece.tick && abs < piece.tick + piece.dur) out.push(abs);
    }
    if (piece.tick > tick) out.push(piece.tick);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}
