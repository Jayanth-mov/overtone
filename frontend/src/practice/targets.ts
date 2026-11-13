/**
 * Practice targets come from the same arrangement the Sheet shows:
 * `arrange(score, settings)` with the Interpretation panel's settings and the
 * instrument of the practice mode. What you see is what you are scored on.
 *
 * - Sing: the vocal track's notes (with lyric syllables).
 * - Piano: the notes of the piano track(s), split into hands.
 * - Guitar: the arrangement's chords; sounding symbol for checking, shape for diagrams.
 *
 * Times are the performed seconds carried by each note (`start_s`/`end_s`),
 * because the player follows the original recording, not the quantised grid.
 */
import type { Arrangement, ArrangementSettings, ArrNote, ArrTrack } from '../score/interpret';
import { buildTimeMap, type TimeMap } from '../score/timemap';
import type { Score } from '../score/types';
import type { Instrument, InterpretationState } from '../state/interpretation';
import { parseChordSymbol } from './scoring/chroma';
import type { ChordTarget } from './scoring/guitar';
import type { Hand, HandFilter, PianoTarget } from './scoring/piano';
import type { SingTarget } from './scoring/sing';

export type PracticeMode = 'sing' | 'piano' | 'guitar';

export const PRACTICE_MODES: PracticeMode[] = ['sing', 'piano', 'guitar'];

export const MODE_INSTRUMENT: Record<PracticeMode, Instrument> = { sing: 'voice', piano: 'piano', guitar: 'guitar' };

export const MODE_LABEL: Record<PracticeMode, string> = { sing: 'Sing', piano: 'Piano', guitar: 'Guitar' };

/** The stem that holds the player's own part (lowered while practicing). */
export const MODE_STEM: Record<PracticeMode, string> = { sing: 'vocals', piano: 'piano', guitar: 'guitar' };

export function modeForInstrument(instrument: Instrument): PracticeMode | null {
  switch (instrument) {
    case 'voice':
      return 'sing';
    case 'piano':
      return 'piano';
    case 'guitar':
      return 'guitar';
    default:
      return null;
  }
}

export function arrangementSettings(
  s: Pick<InterpretationState, 'level' | 'transpose' | 'capo' | 'vocalRange' | 'simpleChords'>,
  instrument: Instrument,
): ArrangementSettings {
  return {
    instrument,
    level: s.level,
    transpose: s.transpose,
    capo: s.capo,
    vocalRange: s.vocalRange,
    simpleChords: s.simpleChords,
  };
}

/** Melody notes below this transcription confidence are shown but not scored. */
export const MIN_SCORED_CONFIDENCE = 0.25;
/** Notes shorter than this (song s) are not scored for singing. */
const MIN_SING_DURATION = 0.06;
/** Chords shorter than this (song s) cannot be heard reliably and are not scored. */
const MIN_CHORD_DURATION = 0.3;

function timesOf(n: { tick: number; dur: number; start_s: number; end_s: number }, tm: TimeMap): { start: number; end: number } {
  let start = n.start_s;
  let end = n.end_s;
  if (!Number.isFinite(start)) start = tm.tickToSeconds(n.tick);
  if (!Number.isFinite(end) || end <= start) end = tm.tickToSeconds(n.tick + Math.max(1, n.dur));
  if (end <= start) end = start + 0.1;
  return { start, end };
}

/** The track that carries the sung line. */
export function pickVocalTrack(arr: Arrangement): ArrTrack | null {
  const tracks = arr.tracks.filter((t) => t.notes.length > 0);
  return (
    tracks.find((t) => t.instrument === 'voice' && t.role === 'melody') ??
    tracks.find((t) => t.instrument === 'voice') ??
    tracks.find((t) => t.role === 'melody') ??
    tracks.find((t) => /voc|voice|melody|lead|sing/i.test(`${t.id} ${t.name}`)) ??
    tracks.find((t) => t.notes.some((n) => n.lyric)) ??
    tracks[0] ??
    null
  );
}

export function buildSingTargets(arr: Arrangement, score: Score): SingTarget[] {
  const track = pickVocalTrack(arr);
  if (!track) return [];
  const tm = buildTimeMap(score);
  // Melody-derived notes carry the transcription confidence. Fallback for arrangements
  // without it: match the score's melody notes by performed start.
  let byStart: Map<number, number> | null = null;
  const lookup = (n: ArrNote): number => {
    if (typeof n.confidence === 'number' && Number.isFinite(n.confidence)) return n.confidence;
    if (!byStart) {
      byStart = new Map();
      for (const m of score.melody) byStart.set(Math.round(m.start_s * 1000), m.confidence);
    }
    const k = Math.round(n.start_s * 1000);
    return byStart.get(k) ?? byStart.get(k - 1) ?? byStart.get(k + 1) ?? 1;
  };
  const notes = [...track.notes].sort((a, b) => a.start_s - b.start_s || a.tick - b.tick);
  const out: SingTarget[] = [];
  for (const n of notes) {
    const { start, end } = timesOf(n, tm);
    const prev = out[out.length - 1];
    if (prev && start < prev.end) {
      // One voice: never overlap (the scorer looks notes up by time).
      if (start <= prev.start) continue;
      prev.end = start;
    }
    out.push({
      start,
      end,
      midi: n.midi,
      lyric: n.lyric ?? null,
      scored: lookup(n) >= MIN_SCORED_CONFIDENCE,
    });
  }
  for (const t of out) if (t.end - t.start < MIN_SING_DURATION) t.scored = false;
  return out;
}

function trackHand(track: ArrTrack): Hand | null {
  const label = `${track.id} ${track.name}`;
  if (/\b(lh|lower)\b|left|bass/i.test(label)) return 'L';
  if (/\b(rh|upper)\b|right|treble|melody/i.test(label)) return 'R';
  if (track.clef === 'bass') return 'L';
  return null;
}

/**
 * Hand for a piano note: its own annotation, else the track's, else right
 * (the Sheet draws un-annotated notes on the right-hand staff). Notes of a
 * non-piano track (e.g. the melody stub) fall back to a split at middle C.
 */
export function noteHand(n: ArrNote, track: ArrTrack | null): Hand {
  if (n.hand) return n.hand;
  const fromTrack = track ? trackHand(track) : null;
  if (fromTrack) return fromTrack;
  if (track && track.instrument !== 'piano') return n.midi >= 60 ? 'R' : 'L';
  return 'R';
}

export function handScored(hand: Hand, filter: HandFilter): boolean {
  return filter === 'both' || (filter === 'right' ? hand === 'R' : hand === 'L');
}

export function buildPianoTargets(arr: Arrangement, score: Score, filter: HandFilter): PianoTarget[] {
  const tm = buildTimeMap(score);
  const pianoTracks = arr.tracks.filter((t) => t.instrument === 'piano' && t.notes.length > 0);
  const tracks = pianoTracks.length ? pianoTracks : arr.tracks.filter((t) => t.notes.length > 0);
  const out: PianoTarget[] = [];
  for (const track of tracks) {
    for (const n of track.notes) {
      const { start, end } = timesOf(n, tm);
      const hand = noteHand(n, track);
      out.push({ start, end, midi: n.midi, hand, scored: handScored(hand, filter) });
    }
  }
  out.sort((a, b) => a.start - b.start || a.midi - b.midi);
  // Drop exact duplicates (the same key twice at once cannot be played).
  return out.filter((t, i) => i === 0 || !(t.midi === out[i - 1].midi && Math.abs(t.start - out[i - 1].start) < 0.005));
}

export function buildChordTargets(arr: Arrangement, score: Score): ChordTarget[] {
  const tm = buildTimeMap(score);
  const out: ChordTarget[] = [];
  const chords = [...arr.chords].sort((a, b) => a.start_s - b.start_s || a.tick - b.tick);
  for (const c of chords) {
    const { start, end } = timesOf(c, tm);
    // Prefer the arrangement's own pitch classes (root first); parse the symbol otherwise.
    const parsed = c.pcs && c.pcs.length ? { pcs: [...new Set(c.pcs.map((p) => ((p % 12) + 12) % 12))], root: ((c.pcs[0] % 12) + 12) % 12 } : parseChordSymbol(c.symbol);
    const pcs = parsed?.pcs ?? [];
    const prev = out[out.length - 1];
    if (prev && start < prev.end) {
      if (start <= prev.start) continue;
      prev.end = start;
    }
    out.push({
      start,
      end,
      symbol: c.symbol,
      shape: c.shape || c.symbol,
      pcs,
      root: parsed?.root ?? null,
      diagram: c.diagram ?? null,
      scored: pcs.length >= 2,
    });
  }
  for (const t of out) if (t.end - t.start < MIN_CHORD_DURATION) t.scored = false;
  return out;
}

export interface SectionSpan {
  index: number;
  label: string;
  start: number;
  end: number;
}

/** Song sections in seconds; the whole song as one span when there are none. */
export function sectionSpans(score: Score): SectionSpan[] {
  const spans = score.sections
    .filter((s) => Number.isFinite(s.start_s) && Number.isFinite(s.end_s) && s.end_s > s.start_s)
    .map((s, index) => ({ index, label: s.label || `Section ${index + 1}`, start: s.start_s, end: s.end_s }));
  if (spans.length) return spans;
  const end = score.duration_s > 0 ? score.duration_s : (score.bars[score.bars.length - 1]?.end_s ?? 0);
  return [{ index: 0, label: 'Whole song', start: 0, end }];
}

/** Index into `spans` of the section containing `t` (nearest earlier one), or -1. */
export function sectionIndexAt(spans: readonly SectionSpan[], t: number): number {
  let found = -1;
  for (let i = 0; i < spans.length; i++) {
    if (spans[i].start <= t + 1e-6) found = i;
    else break;
  }
  // Before the first section (e.g. a pickup): count it with the first one.
  return found >= 0 ? found : spans.length ? 0 : -1;
}
