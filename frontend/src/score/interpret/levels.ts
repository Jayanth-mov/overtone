/**
 * Difficulty levels as checkable limits (spec §8): every arrangement is
 * validated against them and each violation becomes a readable warning.
 */
import type { Bar } from '../types';
import type { Instrument, Level } from '../../state/interpretation';
import { barIndexAt, virtualStart, type Meter } from './meter';
import type { ArrNote, ArrTrack } from './types';

export interface LevelLimits {
  /**
   * Shortest written grid step in ticks (240 = eighths, 120 = sixteenths).
   * Melodic lines use fixed note values in every meter; strum and bass-root
   * patterns follow the felt pulse, so with a meter their grid is derived from
   * it (a dotted quarter in 6/8, an eighth in 7/8).
   */
  grid: number;
  /** Triplets allowed. */
  triplets: boolean;
  /** Most note onsets inside one beat (a quarter note at most: half-note beats count per quarter), per staff/hand. */
  maxOnsetsPerBeat: number;
  /** Most notes sounding together, per staff/hand. */
  maxSimultaneous: number;
  /** Widest interval (semitones) between notes struck together in one hand. */
  maxSpan: number;
  /** Fretted instruments: highest fret above the capo. */
  maxFret: number;
  /** Fretted instruments: widest fret stretch inside one chord. */
  maxStretch: number;
}

export type TrackPart = 'melody' | 'chords' | 'right' | 'left' | 'part' | 'bass';

const L = (l: Partial<LevelLimits>): LevelLimits => ({
  grid: 120,
  triplets: false,
  maxOnsetsPerBeat: 4,
  maxSimultaneous: 1,
  maxSpan: 0,
  maxFret: 24,
  maxStretch: 5,
  ...l,
});

/**
 * Limits for one staff/hand of an instrument at a level. With `meter`, the
 * grids of pulse-based patterns (strums, easy bass roots) follow its pulse;
 * without it they assume quarter-note beats.
 */
export function levelLimits(instrument: Instrument, level: Level, part: TrackPart, meter?: Meter): LevelLimits {
  const lim = baseLimits(instrument, level, part);
  if (!meter) return lim;
  if (instrument === 'guitar' && part === 'chords') {
    // Easy strums every pulse; the medium pattern adds the off-beat (an eighth into a dotted pulse in compound time).
    return { ...lim, grid: level === 'easy' ? meter.pulseTicks : meter.compound ? meter.beatTicks : meter.pulseTicks / 2 };
  }
  if (instrument === 'bass' && level === 'easy') return { ...lim, grid: meter.pulseTicks };
  return lim;
}

function baseLimits(instrument: Instrument, level: Level, part: TrackPart): LevelLimits {
  switch (instrument) {
    case 'voice':
      return level === 'easy'
        ? L({ grid: 240, maxOnsetsPerBeat: 2 })
        : level === 'medium'
          ? L({ grid: 120, maxOnsetsPerBeat: 4 })
          : L({ grid: 60, triplets: true, maxOnsetsPerBeat: 8 });
    case 'piano':
      if (part === 'left') {
        return level === 'easy'
          ? L({ grid: 240, maxOnsetsPerBeat: 1, maxSimultaneous: 1 })
          : level === 'medium'
            ? L({ grid: 240, maxOnsetsPerBeat: 2, maxSimultaneous: 3, maxSpan: 9 })
            : L({ grid: 60, triplets: true, maxOnsetsPerBeat: 8, maxSimultaneous: 4, maxSpan: 12 });
      }
      return level === 'easy'
        ? L({ grid: 240, maxOnsetsPerBeat: 2 })
        : level === 'medium'
          ? L({ grid: 120, maxOnsetsPerBeat: 4 })
          : L({ grid: 60, triplets: true, maxOnsetsPerBeat: 8, maxSimultaneous: 4, maxSpan: 12 });
    case 'guitar':
      if (part === 'chords') {
        return level === 'easy'
          ? L({ grid: 480, maxOnsetsPerBeat: 1, maxSimultaneous: 6, maxSpan: 48, maxFret: 4, maxStretch: 3 })
          : L({ grid: 240, maxOnsetsPerBeat: 2, maxSimultaneous: 6, maxSpan: 48, maxFret: 12, maxStretch: 4 });
      }
      if (part === 'melody') {
        // Medium tabs the melody on a sixteenth grid; full (no transcribed guitar part) tabs it as sung, triplets included.
        return level === 'full'
          ? L({ grid: 60, triplets: true, maxOnsetsPerBeat: 8, maxFret: 12, maxStretch: 4 })
          : L({ grid: 120, maxOnsetsPerBeat: 4, maxFret: 12, maxStretch: 4 });
      }
      return L({ grid: 60, triplets: true, maxOnsetsPerBeat: 8, maxSimultaneous: 6, maxSpan: 48, maxFret: 17, maxStretch: 5 });
    case 'bass':
      return level === 'easy'
        ? L({ grid: 480, maxOnsetsPerBeat: 1, maxFret: 5, maxStretch: 3 })
        : level === 'medium'
          ? L({ grid: 240, maxOnsetsPerBeat: 2, maxFret: 7, maxStretch: 4 })
          : L({ grid: 60, triplets: true, maxOnsetsPerBeat: 8, maxFret: 15, maxStretch: 5 });
  }
}

/** Which part of the level table a track (or a piano hand) belongs to. */
export function partOf(track: ArrTrack, hand?: 'L' | 'R'): TrackPart {
  if (track.instrument === 'piano') return hand === 'L' ? 'left' : 'right';
  if (track.instrument === 'bass') return 'bass';
  if (track.role === 'chords') return 'chords';
  if (track.role === 'melody') return 'melody';
  return track.instrument === 'voice' ? 'melody' : 'part';
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * Check one track against the limits of its level. Returns human-readable
 * warnings (one per kind of problem, with a count), empty when it complies.
 */
export function validateTrack(track: ArrTrack, level: Level, bars: Bar[], meter: Meter): string[] {
  const warnings: string[] = [];
  const hands: { hand?: 'L' | 'R'; notes: ArrNote[]; label: string }[] =
    track.instrument === 'piano'
      ? [
          { hand: 'R', notes: track.notes.filter((n) => n.hand !== 'L'), label: `${track.name} (right hand)` },
          { hand: 'L', notes: track.notes.filter((n) => n.hand === 'L'), label: `${track.name} (left hand)` },
        ]
      : [{ notes: track.notes, label: track.name }];

  // Onset density is judged per beat, but never per more than a quarter note (2/2 counts per quarter).
  const densityUnit = Math.min(meter.beatTicks, 480);
  for (const { hand, notes, label } of hands) {
    if (notes.length === 0) continue;
    const lim = levelLimits(track.instrument, level, partOf(track, hand), meter);
    const byTick = new Map<number, ArrNote[]>();
    for (const n of notes) {
      const list = byTick.get(n.tick) ?? [];
      list.push(n);
      byTick.set(n.tick, list);
    }
    let tooMany = 0;
    let tooWide = 0;
    let offGrid = 0;
    for (const [tick, group] of byTick) {
      if (group.length > lim.maxSimultaneous) tooMany++;
      const midis = group.map((g) => g.midi);
      if (Math.max(...midis) - Math.min(...midis) > lim.maxSpan) tooWide++;
      if (bars.length) {
        const bar = bars[barIndexAt(bars, tick)];
        const off = tick - bar.tick + virtualStart(bar, meter);
        const ok = off % lim.grid === 0 || (lim.triplets && (off * 6) % meter.pulseTicks === 0);
        if (!ok) offGrid++;
      }
    }
    // Onsets per beat.
    const perBeat = new Map<string, number>();
    for (const tick of byTick.keys()) {
      if (!bars.length) break;
      const bi = barIndexAt(bars, tick);
      const bar = bars[bi];
      const beat = Math.floor((tick - bar.tick + virtualStart(bar, meter)) / densityUnit);
      const key = `${bi}:${beat}`;
      perBeat.set(key, (perBeat.get(key) ?? 0) + 1);
    }
    const busyBeats = [...perBeat.values()].filter((v) => v > lim.maxOnsetsPerBeat).length;

    if (tooMany) warnings.push(`${label}: ${plural(tooMany, 'chord')} with more than ${lim.maxSimultaneous} notes`);
    if (tooWide) warnings.push(`${label}: ${plural(tooWide, 'chord')} wider than ${lim.maxSpan} semitones`);
    if (busyBeats) warnings.push(`${label}: ${plural(busyBeats, 'beat')} with more than ${lim.maxOnsetsPerBeat} notes`);
    if (offGrid) warnings.push(`${label}: ${plural(offGrid, 'note')} off the level's rhythm grid`);

    if (track.tuning) {
      const unplayable = notes.filter((n) => n.string === undefined || n.fret === undefined).length;
      const high = notes.filter((n) => (n.fret ?? 0) > lim.maxFret).length;
      let stretched = 0;
      for (const group of byTick.values()) {
        const frets = group.map((g) => g.fret ?? 0).filter((f) => f > 0);
        if (frets.length > 1 && Math.max(...frets) - Math.min(...frets) > lim.maxStretch) stretched++;
      }
      if (unplayable) warnings.push(`${label}: ${plural(unplayable, 'note')} cannot be played on this tuning`);
      if (high) warnings.push(`${label}: ${plural(high, 'note')} above fret ${lim.maxFret}`);
      if (stretched) warnings.push(`${label}: ${plural(stretched, 'chord')} with a stretch over ${lim.maxStretch} frets`);
    }
  }
  return warnings;
}
