/**
 * The interpretation engine (spec §8): score + settings → arrangement.
 *
 * | Instrument | Easy | Medium | Full |
 * |---|---|---|---|
 * | Voice  | melody (8th grid) in the singer's range, lyrics, simple chords | 16th grid, all chords | as transcribed |
 * | Piano  | melody RH, chord roots LH | melody + blocked triads in closest inversion | transcribed part, else melody + fuller voicings |
 * | Guitar | simple open chords, auto capo, strum slashes, diagrams | all chords incl. barre/7ths + melody tab | transcribed part as tab |
 * | Bass   | roots on chord changes | roots + fifths following the bass/kick rhythm | transcribed part as tab |
 *
 * Everything is deterministic: the same score and settings always give the same notes.
 */
import type { Bar, ChordEvent, Score } from '../types';
import { buildTimeMap, type TimeMap } from '../timemap';
import type { Instrument, Level, NotationStyle } from '../../state/interpretation';
import {
  NO_CHORD,
  chordFifthPc,
  chordIntervals,
  chordTones,
  chordWithNames,
  formatChord,
  isNoChord,
  parseChordSymbol,
  simplifySuffix,
  suffixForQuality,
  transposeChord,
} from './chords';
import { fingerEvents } from './fingering';
import { BASS_TUNING, GUITAR_NAMES, GUITAR_TUNING, bestShape, searchCapo } from './guitar';
import { levelLimits, validateTrack, type TrackPart } from './levels';
import { barIndexAt, gridEnd, meterOf, snapTick, virtualStart, type Meter } from './meter';
import { keyContext, median, mod12, octaveShiftInto, transposeKey, type KeyContext } from './music';
import { closestVoicing, limitChord, pitchAtOrAbove, splitHands } from './piano';
import { groupStarts, homophonic, monophonic, pulseStarts, regularizeTriplets, splitAtBars } from './rhythm';
import type {
  ArrChord,
  ArrNote,
  ArrTrack,
  Arrangement,
  ArrangementSettings,
  CapoChoice,
  ChordDiagram,
  Clef,
} from './types';
import { bestOctaveShift, pcDistance } from './voice';

interface Ctx {
  score: Score;
  settings: ArrangementSettings;
  level: Level;
  meter: Meter;
  bars: Bar[];
  end: number;
  tm: TimeMap;
  transpose: number;
  keyCtx: KeyContext;
  notation: NotationStyle;
  warnings: string[];
}

const INSTRUMENT_NAMES: Record<Instrument, string> = { voice: 'Voice', piano: 'Piano', guitar: 'Guitar', bass: 'Bass' };

function clampInt(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(Number.isFinite(v) ? v : 0)));
}

function timed(ctx: Ctx, tick: number, dur: number): { start_s: number; end_s: number } {
  return { start_s: ctx.tm.tickToSeconds(tick), end_s: ctx.tm.tickToSeconds(tick + dur) };
}

function byTickThenPitch(a: ArrNote, b: ArrNote): number {
  return a.tick - b.tick || a.midi - b.midi;
}

// --------------------------------------------------------------------------- //
// Chords
// --------------------------------------------------------------------------- //

/** The symbol a level shows for a score chord, before transposition. */
function baseSymbol(c: ChordEvent, simple: boolean): string {
  if (isNoChord(c.symbol) && !c.root) return NO_CHORD;
  const parsed =
    parseChordSymbol(c.symbol) ?? (c.root ? parseChordSymbol(formatChord(c.root, suffixForQuality(c.quality), c.bass)) : null);
  if (!parsed) return isNoChord(c.symbol) ? NO_CHORD : c.symbol;
  if (!simple) return parseChordSymbol(c.symbol) ? c.symbol : formatChord(parsed.root, parsed.suffix, parsed.bass);
  const s = c.simple ? parseChordSymbol(c.simple) : null;
  if (s) return formatChord(s.root, s.suffix, null);
  return formatChord(parsed.root, simplifySuffix(parsed.suffix), null);
}

function buildChords(ctx: Ctx): ArrChord[] {
  const simple = ctx.settings.simpleChords || ctx.level === 'easy';
  const src = [...ctx.score.chords].filter((c) => c.dur > 0 && c.tick < ctx.end).sort((a, b) => a.tick - b.tick);
  let out: ArrChord[] = [];
  for (const [i, c0] of src.entries()) {
    // One chord at a time: a chord ends where the next begins.
    const next = src[i + 1];
    const c = next && c0.tick + c0.dur > next.tick ? { ...c0, dur: next.tick - c0.tick, end_s: next.start_s } : c0;
    if (c.dur <= 0) continue;
    const base = baseSymbol(c, simple);
    const symbol = base === NO_CHORD || mod12(ctx.transpose) === 0 ? base : transposeChord(base, ctx.transpose, ctx.keyCtx);
    out.push({ tick: c.tick, dur: c.dur, start_s: c.start_s, end_s: c.end_s, symbol, shape: symbol });
  }
  if (ctx.level === 'easy') out = snapChordsToPulse(out, ctx);
  out = mergeRepeats(out);
  // "N.C." before the first real chord adds nothing to the chart.
  while (out.length && isNoChord(out[0].symbol)) out.shift();
  for (const c of out) c.pcs = isNoChord(c.symbol) ? [] : (chordTones(c.symbol)?.pcs ?? []);
  return out;
}

/** Easy level: chord changes move to the nearest beat; when two land on one beat the longer chord stays. */
function snapChordsToPulse(chords: ArrChord[], ctx: Ctx): ArrChord[] {
  const snapped: ArrChord[] = [];
  for (const c of chords) {
    const t = snapTick(c.tick, ctx.meter.pulseTicks, ctx.bars, ctx.meter);
    const e = snapTick(c.tick + c.dur, ctx.meter.pulseTicks, ctx.bars, ctx.meter);
    const item = { ...c, tick: t, dur: Math.max(0, e - t) };
    const last = snapped[snapped.length - 1];
    if (last && last.tick === t) {
      if (item.dur > last.dur) snapped[snapped.length - 1] = item;
      continue;
    }
    snapped.push(item);
  }
  // Re-derive lengths so nothing overlaps.
  for (let i = 0; i < snapped.length; i++) {
    const next = snapped[i + 1];
    const end = Math.min(snapped[i].tick + Math.max(snapped[i].dur, ctx.meter.pulseTicks), next ? next.tick : ctx.end);
    snapped[i].dur = end - snapped[i].tick;
    Object.assign(snapped[i], timed(ctx, snapped[i].tick, snapped[i].dur));
  }
  return snapped.filter((c) => c.dur > 0);
}

/** Join neighbouring chords with the same symbol (simplification often creates them). */
function mergeRepeats(chords: ArrChord[]): ArrChord[] {
  const out: ArrChord[] = [];
  for (const c of chords) {
    const prev = out[out.length - 1];
    if (prev && prev.symbol === c.symbol && prev.tick + prev.dur >= c.tick) {
      prev.dur = Math.max(prev.dur, c.tick + c.dur - prev.tick);
      prev.end_s = Math.max(prev.end_s, c.end_s);
      continue;
    }
    out.push({ ...c });
  }
  return out;
}

/** Pitch classes for a chord reduced to its triad (root, third/sus, fifth). */
function triadPcs(symbol: string): number[] {
  const p = parseChordSymbol(symbol);
  if (!p) return [];
  const iv = chordIntervals(simplifySuffix(p.suffix)).intervals;
  return iv.slice(0, 3).map((i) => mod12(p.rootPc + i));
}

function bassPcOf(symbol: string): number | null {
  const t = chordTones(symbol);
  if (!t) return null;
  return t.bassPc ?? t.rootPc;
}

/** Lowest MIDI note of pitch class `pc` at least `minGap` semitones above `above`. */
function pitchAbove(pc: number, above: number, minGap: number): number {
  return pitchAtOrAbove(pc, above + minGap);
}

/**
 * Open left-hand voicing for "full" piano without a transcription: the bass
 * note (slash bass or root, C2–B2), then the chord's fifth and root above it
 * (each at least a minor third higher, so the low register stays clear),
 * within an octave. G/B → B2 D3 G3; Bdim → B2 F3 B3; C → C2 G2 C3.
 */
function leftHandVoicing(symbol: string): number[] {
  const t = chordTones(symbol);
  if (!t) return [];
  const bass = pitchAtOrAbove(t.bassPc ?? t.rootPc, 36);
  const fifthPc = chordFifthPc(symbol);
  // No fifth in the chord (e.g. a "no5" voicing): use its third, else just the root.
  const colourPc = fifthPc ?? t.pcs.find((pc) => pc !== t.rootPc) ?? null;
  const upper = [colourPc, t.rootPc].filter((pc): pc is number => pc !== null).map((pc) => pitchAbove(pc, bass, 3));
  return limitChord([bass, ...upper], 3, 12, 'bottom');
}

/** Chord spans cut at bar lines (N.C. skipped), with the chord they belong to. */
function chordSegments(chords: ArrChord[], ctx: Ctx): { tick: number; dur: number; chord: ArrChord }[] {
  const out: { tick: number; dur: number; chord: ArrChord }[] = [];
  for (const c of chords) {
    if (isNoChord(c.symbol) || !c.pcs?.length) continue;
    for (const seg of splitAtBars(c.tick, c.dur, ctx.bars)) out.push({ tick: seg.tick, dur: seg.dur, chord: c });
  }
  return out;
}

// --------------------------------------------------------------------------- //
// Melody
// --------------------------------------------------------------------------- //

/** The score's melody, transposed, as arrangement notes. */
function melodyNotes(ctx: Ctx): ArrNote[] {
  return ctx.score.melody
    .filter((n) => n.dur > 0 && n.tick < ctx.end)
    .map((n) => ({
      tick: n.tick,
      dur: Math.min(n.dur, ctx.end - n.tick),
      midi: n.midi + ctx.transpose,
      start_s: n.start_s,
      end_s: n.end_s,
      velocity: 90,
      lyric: n.lyric,
      confidence: n.confidence,
    }));
}

/** Level grid for melodic lines: eighths (easy), sixteenths (medium) or as transcribed (full). */
function simplifyLine(notes: ArrNote[], ctx: Ctx): ArrNote[] {
  if (ctx.level === 'easy') return monophonic(notes, 240, ctx.bars, ctx.meter);
  if (ctx.level === 'medium') return monophonic(notes, 120, ctx.bars, ctx.meter);
  return monophonic(regularizeTriplets(notes, ctx.bars, ctx.meter), null, ctx.bars, ctx.meter);
}

function clefFor(notes: ArrNote[]): Clef {
  if (notes.length === 0) return 'treble';
  const m = median(notes.map((n) => n.midi));
  if (m >= 59) return 'treble';
  if (m >= 47) return 'treble8vb';
  return 'bass';
}

function noteRange(notes: ArrNote[]): { low: number; high: number } | null {
  if (notes.length === 0) return null;
  return { low: Math.min(...notes.map((n) => n.midi)), high: Math.max(...notes.map((n) => n.midi)) };
}

// --------------------------------------------------------------------------- //
// Fretted helpers
// --------------------------------------------------------------------------- //

/** Fold notes into the playable range by octaves, finger them, and drop what still cannot be played. */
function fingerTrack(
  notes: ArrNote[],
  ctx: Ctx,
  opts: { tuning: number[]; capo: number; part: TrackPart; label: string; preferOpen: boolean },
): ArrNote[] {
  const lim = levelLimits(ctx.settings.instrument, ctx.level, opts.part);
  const lowest = Math.min(...opts.tuning) + opts.capo;
  const highest = Math.max(...opts.tuning) + opts.capo + lim.maxFret;
  const folded = notes.map((n) => {
    let midi = n.midi;
    while (midi < lowest) midi += 12;
    while (midi > highest && midi - 12 >= lowest) midi -= 12;
    return { ...n, midi };
  });
  const groups: ArrNote[][] = [];
  for (const n of [...folded].sort(byTickThenPitch)) {
    const g = groups[groups.length - 1];
    if (g && g[0].tick === n.tick) {
      if (!g.some((m) => m.midi === n.midi)) g.push(n);
    } else groups.push([n]);
  }
  const res = fingerEvents(
    groups.map((g, i) => ({ midis: g.map((n) => n.midi), gap: i > 0 ? g[0].tick - groups[i - 1][0].tick : undefined })),
    { tuning: opts.tuning, capo: opts.capo, maxFret: lim.maxFret, maxStretch: lim.maxStretch, preferOpen: opts.preferOpen },
  );
  const out: ArrNote[] = [];
  let dropped = 0;
  groups.forEach((g, i) => {
    g.forEach((n, j) => {
      const pos = res.positions[i]?.[j];
      if (!pos) {
        dropped++;
        return;
      }
      out.push({ ...n, string: pos.string, fret: pos.fret });
    });
  });
  if (dropped > 0) ctx.warnings.push(`${opts.label}: ${dropped} note${dropped === 1 ? '' : 's'} left out (no comfortable position within fret ${lim.maxFret})`);
  return out;
}

function fretStaff(ctx: Ctx): ArrTrack['staff'] {
  return ctx.notation === 'standard' ? 'standard' : ctx.notation === 'tab' ? 'tab' : 'both';
}

// --------------------------------------------------------------------------- //
// Instruments
// --------------------------------------------------------------------------- //

function arrangeVoice(ctx: Ctx): { tracks: ArrTrack[]; octave: number; range: { low: number; high: number } | null } {
  const raw = melodyNotes(ctx);
  const range = ctx.settings.vocalRange;
  const octave = range ? bestOctaveShift(raw.map((n) => ({ midi: n.midi, dur: n.dur })), range) : 0;
  const notes = simplifyLine(
    raw.map((n) => ({ ...n, midi: n.midi + octave })),
    ctx,
  ).sort(byTickThenPitch);
  if (notes.length === 0) ctx.warnings.push('No vocal melody was found for this song yet; showing the chords only.');
  if (range && notes.length) {
    const outside = notes.filter((n) => n.midi < range.low || n.midi > range.high).length;
    if (outside > 0) {
      ctx.warnings.push(
        `${outside} note${outside === 1 ? ' is' : 's are'} outside the ${range.label} range; try “Fit to my range”.`,
      );
    }
  }
  const track: ArrTrack = {
    id: 'voice',
    name: 'Voice',
    instrument: 'voice',
    clef: clefFor(notes),
    staff: 'standard',
    notes,
    role: 'melody',
  };
  return { tracks: [track], octave, range: noteRange(notes) };
}

function arrangePiano(ctx: Ctx, chords: ArrChord[]): ArrTrack[] {
  const segs = chordSegments(chords, ctx);
  const raw = melodyNotes(ctx);
  const shift = raw.length ? octaveShiftInto(median(raw.map((n) => n.midi)), 60, 72) : 0;
  const melody = raw.map((n) => ({ ...n, midi: n.midi + shift }));
  let right: ArrNote[] = [];
  let left: ArrNote[] = [];
  const transcribed = (ctx.score.parts.piano ?? []).filter((n) => n.dur > 0 && n.tick < ctx.end);

  if (ctx.level === 'full' && transcribed.length > 0) {
    const notes: ArrNote[] = transcribed.map((n) => ({
      tick: n.tick,
      dur: Math.min(n.dur, ctx.end - n.tick),
      midi: n.midi + ctx.transpose,
      start_s: n.start_s,
      end_s: n.end_s,
      velocity: n.velocity,
    }));
    const hands = splitHands(notes);
    right = handVoice(hands.right, 'R', ctx);
    left = handVoice(hands.left, 'L', ctx);
  } else {
    right = simplifyLine(melody, ctx).map((n) => ({ ...n, hand: 'R' as const }));
    if (melody.length === 0) ctx.warnings.push('No melody was found for this song yet; the right hand rests.');
    if (ctx.level === 'easy') {
      for (const seg of segs) {
        const pc = bassPcOf(seg.chord.symbol);
        if (pc === null) continue;
        left.push({ tick: seg.tick, dur: seg.dur, midi: pitchAtOrAbove(pc, 48), velocity: 70, hand: 'L', ...timed(ctx, seg.tick, seg.dur) });
      }
    } else if (ctx.level === 'medium') {
      let prev: number[] | null = null;
      for (const seg of segs) {
        const pcs = triadPcs(seg.chord.symbol);
        if (pcs.length === 0) continue;
        const starts = groupStarts(seg.tick, seg.dur, ctx.bars, ctx.meter);
        starts.forEach((t, k) => {
          const e = k + 1 < starts.length ? starts[k + 1] : seg.tick + seg.dur;
          const voicing = closestVoicing(pcs, prev, 43, 60, 52, levelLimits('piano', 'medium', 'left').maxSpan);
          prev = voicing;
          for (const midi of voicing) left.push({ tick: t, dur: e - t, midi, velocity: 70, hand: 'L', ...timed(ctx, t, e - t) });
        });
      }
    } else {
      // Full without a transcription: melody with chord tones under it, open left-hand voicings.
      right = harmonizeMelody(right, chords, ctx);
      for (const seg of segs) {
        const voicing = leftHandVoicing(seg.chord.symbol);
        if (voicing.length === 0) continue;
        const starts = groupStarts(seg.tick, seg.dur, ctx.bars, ctx.meter);
        starts.forEach((t, k) => {
          const e = k + 1 < starts.length ? starts[k + 1] : seg.tick + seg.dur;
          for (const midi of voicing) {
            left.push({ tick: t, dur: e - t, midi, velocity: 70, hand: 'L', ...timed(ctx, t, e - t) });
          }
        });
      }
    }
  }
  right = homophonic(right, null, ctx.bars, ctx.meter).map((n) => ({ ...n, hand: 'R' as const }));
  left = homophonic(left, null, ctx.bars, ctx.meter).map((n) => ({ ...n, hand: 'L' as const }));
  return [
    {
      id: 'piano',
      name: 'Piano',
      instrument: 'piano',
      clef: 'treble',
      staff: 'standard',
      notes: [...right, ...left].sort(byTickThenPitch),
      role: transcribed.length > 0 && ctx.level === 'full' ? 'part' : 'melody',
    },
  ];
}

/** One hand of a transcribed piano part: a clean, playable homophonic voice. */
function handVoice(notes: ArrNote[], hand: 'L' | 'R', ctx: Ctx): ArrNote[] {
  const lim = levelLimits('piano', ctx.level, hand === 'L' ? 'left' : 'right');
  const voice = homophonic(regularizeTriplets(notes, ctx.bars, ctx.meter), null, ctx.bars, ctx.meter);
  const byTick = new Map<number, ArrNote[]>();
  for (const n of voice) byTick.set(n.tick, [...(byTick.get(n.tick) ?? []), n]);
  const out: ArrNote[] = [];
  for (const group of byTick.values()) {
    const keep = new Set(limitChord(group.map((g) => g.midi), lim.maxSimultaneous, lim.maxSpan, hand === 'R' ? 'top' : 'bottom'));
    for (const n of group) if (keep.has(n.midi)) out.push({ ...n, hand });
  }
  return out;
}

/** Add up to two chord tones under melody notes that start a chord or a beat group. */
function harmonizeMelody(right: ArrNote[], chords: ArrChord[], ctx: Ctx): ArrNote[] {
  const isGroupStart = (tick: number) => {
    const bar = ctx.bars[barIndexAt(ctx.bars, tick)];
    if (!bar) return false;
    const off = tick - bar.tick + virtualStart(bar, ctx.meter);
    return off === 0 || ctx.meter.groupBounds.includes(off);
  };
  const out: ArrNote[] = [];
  let ci = 0;
  let lastChord: ArrChord | null = null;
  for (const n of right) {
    while (ci + 1 < chords.length && chords[ci + 1].tick <= n.tick) ci++;
    const c = chords[ci] && chords[ci].tick <= n.tick && n.tick < chords[ci].tick + chords[ci].dur ? chords[ci] : null;
    out.push(n);
    if (!c || !c.pcs?.length || n.dur < 240) continue;
    const isChange = c !== lastChord;
    lastChord = c;
    if (!isChange && !isGroupStart(n.tick)) continue;
    const below: number[] = [];
    for (let m = n.midi - 1; m >= n.midi - 12 && below.length < 2; m--) {
      if (c.pcs.includes(mod12(m)) && n.midi - m >= 3) below.push(m);
    }
    for (const midi of below) out.push({ ...n, midi, lyric: null, velocity: 70 });
  }
  return out;
}

function guitarChordsInfo(chords: ArrChord[], capo: number, ctx: Ctx): ArrChord[] {
  const maxFret = ctx.level === 'easy' ? 4 : undefined;
  return chords.map((c) => {
    if (isNoChord(c.symbol)) return { ...c, shape: NO_CHORD, diagram: null };
    const shape = capo === 0 ? c.symbol : chordWithNames(c.symbol, -capo, GUITAR_NAMES);
    const s = bestShape(shape, { maxFret });
    const diagram: ChordDiagram | null = s
      ? { frets: s.frets, fingers: s.fingers, baseFret: s.baseFret, barres: s.barres, difficulty: s.difficulty }
      : null;
    return { ...c, shape, diagram };
  });
}

function strumTimes(seg: { tick: number; dur: number }, ctx: Ctx): number[] {
  const pulses = pulseStarts(seg.tick, seg.dur, ctx.bars, ctx.meter);
  if (ctx.level === 'easy') return pulses;
  // Medium/full strum pattern: down on every beat, plus an upstroke on the "and" of the weak beats.
  const end = seg.tick + seg.dur;
  const out = new Set(pulses);
  for (const p of pulses) {
    const bar = ctx.bars[barIndexAt(ctx.bars, p)];
    const idx = Math.round((p - bar.tick + virtualStart(bar, ctx.meter)) / ctx.meter.pulseTicks);
    const off = ctx.meter.compound ? (ctx.meter.beatTicks * 2) : ctx.meter.pulseTicks / 2;
    if ((ctx.meter.compound || idx % 2 === 1) && p + off < end) out.add(p + off);
  }
  return [...out].sort((a, b) => a - b);
}

function strumTrack(chords: ArrChord[], capo: number, ctx: Ctx, name: string): ArrTrack {
  const notes: ArrNote[] = [];
  for (const seg of chordSegments(chords, ctx)) {
    const d = seg.chord.diagram;
    if (!d) continue;
    const strums = strumTimes(seg, ctx);
    strums.forEach((t, k) => {
      const e = k + 1 < strums.length ? strums[k + 1] : seg.tick + seg.dur;
      if (e <= t) return;
      d.frets.forEach((fret, i) => {
        if (fret < 0 || i >= GUITAR_TUNING.length) return;
        notes.push({ tick: t, dur: e - t, midi: GUITAR_TUNING[i] + capo + fret, string: i + 1, fret, velocity: 70, ...timed(ctx, t, e - t) });
      });
    });
  }
  const missing = chords.filter((c) => !isNoChord(c.symbol) && !c.diagram).map((c) => c.symbol);
  if (missing.length) ctx.warnings.push(`No guitar shape found for ${[...new Set(missing)].join(', ')}.`);
  return {
    id: 'guitar-chords',
    name,
    instrument: 'guitar',
    clef: 'treble8vb',
    staff: fretStaff(ctx),
    notes: notes.sort(byTickThenPitch),
    tuning: [...GUITAR_TUNING],
    capo,
    role: 'chords',
    display: 'slash',
  };
}

function arrangeGuitar(ctx: Ctx, chords: ArrChord[], capo: number): ArrTrack[] {
  const transcribed = (ctx.score.parts.guitar ?? []).filter((n) => n.dur > 0 && n.tick < ctx.end);
  if (ctx.level === 'easy') return [strumTrack(chords, capo, ctx, 'Guitar')];
  if (ctx.level === 'full' && transcribed.length > 0) {
    let notes: ArrNote[] = transcribed.map((n) => ({
      tick: n.tick,
      dur: Math.min(n.dur, ctx.end - n.tick),
      midi: n.midi + ctx.transpose,
      start_s: n.start_s,
      end_s: n.end_s,
      velocity: n.velocity,
    }));
    notes = homophonic(regularizeTriplets(notes, ctx.bars, ctx.meter), null, ctx.bars, ctx.meter);
    notes = fingerTrack(notes, ctx, { tuning: GUITAR_TUNING, capo, part: 'part', label: 'Guitar', preferOpen: false });
    // Fingering may drop notes; make the voice clean again.
    notes = homophonic(notes, null, ctx.bars, ctx.meter);
    return [
      {
        id: 'guitar',
        name: 'Guitar',
        instrument: 'guitar',
        clef: 'treble8vb',
        staff: fretStaff(ctx),
        notes: notes.sort(byTickThenPitch),
        tuning: [...GUITAR_TUNING],
        capo,
        role: 'part',
      },
    ];
  }
  if (ctx.level === 'full') ctx.warnings.push('No transcribed guitar part for this song; showing chords and melody tab instead.');
  const tracks = [strumTrack(chords, capo, ctx, 'Chords')];
  const raw = melodyNotes(ctx);
  if (raw.length > 0) {
    const shift = octaveShiftInto(median(raw.map((n) => n.midi)), 57, 69);
    let notes = simplifyLine(
      raw.map((n) => ({ ...n, midi: n.midi + shift })),
      ctx,
    );
    notes = fingerTrack(notes, ctx, { tuning: GUITAR_TUNING, capo, part: 'melody', label: 'Melody', preferOpen: true });
    tracks.push({
      id: 'guitar-melody',
      name: 'Melody',
      instrument: 'guitar',
      clef: 'treble8vb',
      staff: fretStaff(ctx),
      notes: notes.sort(byTickThenPitch),
      tuning: [...GUITAR_TUNING],
      capo,
      role: 'melody',
    });
  }
  return tracks;
}

function arrangeBass(ctx: Ctx, chords: ArrChord[]): ArrTrack[] {
  const segs = chordSegments(chords, ctx);
  const transcribed = (ctx.score.parts.bass ?? []).filter((n) => n.dur > 0 && n.tick < ctx.end);
  let notes: ArrNote[] = [];
  /** The note the bass plays on a chord change: the slash bass if any, else the root (E1..D#2). */
  const rootOf = (symbol: string) => {
    const pc = bassPcOf(symbol);
    return pc === null ? null : pitchAtOrAbove(pc, 28);
  };
  /**
   * The chord's own fifth (perfect, diminished or augmented; from its root, also
   * for slash chords), placed near the bass note. Chords without a fifth repeat
   * the bass note.
   */
  const fifthOf = (symbol: string, near: number) => {
    const pc = chordFifthPc(symbol);
    if (pc === null) return near;
    const above = pitchAtOrAbove(pc, near + 1);
    return above - near <= 8 ? above : above - 12 >= 28 ? above - 12 : above;
  };

  if (ctx.level === 'full' && transcribed.length > 0) {
    notes = transcribed.map((n) => ({
      tick: n.tick,
      dur: Math.min(n.dur, ctx.end - n.tick),
      midi: n.midi + ctx.transpose,
      start_s: n.start_s,
      end_s: n.end_s,
      velocity: n.velocity,
    }));
    notes = monophonic(regularizeTriplets(notes, ctx.bars, ctx.meter), null, ctx.bars, ctx.meter);
  } else if (ctx.level === 'easy') {
    for (const seg of segs) {
      const root = rootOf(seg.chord.symbol);
      if (root !== null) notes.push({ tick: seg.tick, dur: seg.dur, midi: root, velocity: 80, ...timed(ctx, seg.tick, seg.dur) });
    }
  } else {
    if (ctx.level === 'full') ctx.warnings.push('No transcribed bass part for this song; showing roots and fifths instead.');
    if (transcribed.length > 0) {
      // Follow the played rhythm (it locks with the kick), but play only roots and fifths.
      const rhythm = monophonic(
        transcribed.map((n) => ({ tick: n.tick, dur: n.dur, midi: n.midi + ctx.transpose, start_s: n.start_s, end_s: n.end_s, velocity: n.velocity })),
        240,
        ctx.bars,
        ctx.meter,
      );
      for (const n of rhythm) {
        const seg = segs.find((s) => s.tick <= n.tick && n.tick < s.tick + s.dur);
        if (!seg) continue;
        const root = rootOf(seg.chord.symbol);
        if (root === null) continue;
        const fifth = fifthOf(seg.chord.symbol, root);
        const pick = n.tick !== seg.tick && pcDistance(fifth, n.midi) < pcDistance(root, n.midi) ? fifth : root;
        const end = Math.min(n.tick + n.dur, seg.tick + seg.dur);
        notes.push({ ...n, midi: pick, dur: end - n.tick });
      }
    } else {
      for (const seg of segs) {
        const root = rootOf(seg.chord.symbol);
        if (root === null) continue;
        const starts = groupStarts(seg.tick, seg.dur, ctx.bars, ctx.meter);
        starts.forEach((t, k) => {
          const e = k + 1 < starts.length ? starts[k + 1] : seg.tick + seg.dur;
          const midi = k % 2 === 1 ? fifthOf(seg.chord.symbol, root) : root;
          notes.push({ tick: t, dur: e - t, midi, velocity: 80, ...timed(ctx, t, e - t) });
        });
      }
    }
    notes = monophonic(notes, null, ctx.bars, ctx.meter);
  }
  notes = fingerTrack(notes, ctx, { tuning: BASS_TUNING, capo: 0, part: 'bass', label: 'Bass', preferOpen: ctx.level !== 'full' });
  return [
    {
      id: 'bass',
      name: 'Bass',
      instrument: 'bass',
      clef: 'bass',
      staff: fretStaff(ctx),
      notes: notes.sort(byTickThenPitch),
      tuning: [...BASS_TUNING],
      capo: 0,
      role: 'part',
    },
  ];
}

// --------------------------------------------------------------------------- //
// Entry point
// --------------------------------------------------------------------------- //

/** Turn the smart lead sheet into one player's arrangement (spec §8). Pure and deterministic. */
export function arrange(score: Score, settings: ArrangementSettings): Arrangement {
  const meter = meterOf(score.time_signature);
  const bars = score.bars ?? [];
  const transpose = clampInt(settings.transpose, -24, 24);
  const key = transposeKey(score.key, transpose);
  const ctx: Ctx = {
    score,
    settings,
    level: settings.level,
    meter,
    bars,
    end: gridEnd(bars),
    tm: buildTimeMap(score),
    transpose,
    keyCtx: keyContext(key),
    notation: settings.notation ?? 'both',
    warnings: [],
  };
  if (bars.length === 0) ctx.warnings.push('This song has no bar grid yet; run the rhythm step first.');

  let chords = buildChords(ctx);
  let capo: CapoChoice | null = null;
  if (settings.instrument === 'guitar') {
    const usable = chords.filter((c) => !isNoChord(c.symbol)).map((c) => ({ symbol: c.symbol, dur: c.dur }));
    // Easy charts pay a little per capo fret to avoid barre chords; medium/full allow barres, so a capo must win clearly.
    const search = searchCapo(usable, {
      maxFret: settings.level === 'easy' ? 4 : undefined,
      fretPenalty: settings.level === 'easy' ? 0.12 : 0.35,
    });
    capo =
      settings.capo === 'auto'
        ? { fret: search.capo, auto: true, costs: search.costs }
        : { fret: clampInt(settings.capo, 0, 12), auto: false, costs: search.costs };
    chords = guitarChordsInfo(chords, capo.fret, ctx);
    if (settings.level === 'easy') {
      const hard = chords.filter((c) => c.diagram && c.diagram.barres.length > 0).map((c) => c.shape);
      if (hard.length) ctx.warnings.push(`Barre shapes needed at capo ${capo.fret}: ${[...new Set(hard)].join(', ')}.`);
    }
  }

  let tracks: ArrTrack[] = [];
  let octaveShift = 0;
  let melodyRange: { low: number; high: number } | null = null;
  switch (settings.instrument) {
    case 'voice': {
      const v = arrangeVoice(ctx);
      tracks = v.tracks;
      octaveShift = v.octave;
      melodyRange = v.range;
      break;
    }
    case 'piano':
      tracks = arrangePiano(ctx, chords);
      melodyRange = noteRange(tracks[0].notes.filter((n) => n.hand !== 'L'));
      break;
    case 'guitar':
      tracks = arrangeGuitar(ctx, chords, capo!.fret);
      melodyRange = noteRange(tracks.find((t) => t.role === 'melody')?.notes ?? []);
      break;
    case 'bass':
      tracks = arrangeBass(ctx, chords);
      melodyRange = noteRange(tracks[0].notes);
      break;
  }
  for (const t of tracks) ctx.warnings.push(...validateTrack(t, settings.level, bars, meter));
  if (chords.length === 0) ctx.warnings.push('No chords were detected for this song yet.');

  return {
    settings: {
      instrument: settings.instrument,
      level: settings.level,
      transpose,
      capo: capo?.fret ?? 0,
      vocalRange: settings.vocalRange,
      simpleChords: settings.simpleChords,
      notation: ctx.notation,
    },
    semitones: transpose + octaveShift,
    key,
    timeSignature: score.time_signature,
    bars,
    tracks,
    chords,
    warnings: [...new Set(ctx.warnings)],
    title: score.title,
    tempoBpm: score.tempo_bpm,
    sections: score.sections,
    capo,
    octaveShift,
    melodyRange,
  };
}

/** Human label for the arrangement ("Guitar · Easy · Capo 2"). */
export function describeArrangement(arr: Arrangement): string {
  const parts = [INSTRUMENT_NAMES[arr.settings.instrument], arr.settings.level[0].toUpperCase() + arr.settings.level.slice(1)];
  if (arr.settings.instrument === 'guitar' && arr.capo) parts.push(arr.capo.fret === 0 ? 'No capo' : `Capo ${arr.capo.fret}`);
  return parts.join(' · ');
}
