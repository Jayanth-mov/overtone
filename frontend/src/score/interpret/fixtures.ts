/**
 * Synthetic smart lead sheets for tests, Playwright and visual checks.
 * Deterministic (seeded), musically plausible: a chord progression, a
 * chord-tone melody with syllables, lyric lines, sections and optional
 * transcribed parts. Not imported by the app itself.
 */
import { PPQ, type Bar, type ChordEvent, type LyricLine, type MelodyNote, type PartNote, type Score, type Section } from '../types';
import { chordTones, parseChordSymbol, simplifySuffix } from './chords';
import { fifthsFor, mod12 } from './music';

export interface FixtureOptions {
  title?: string;
  bpm?: number;
  numerator?: number;
  denominator?: number;
  tonic?: string;
  mode?: 'major' | 'minor';
  /** One chord per bar, or several separated by spaces ("C G" = two per bar). Repeats to fill the song. */
  progression?: string[];
  bars?: number;
  /** Pickup bar length in ticks (0 = none). */
  pickup?: number;
  /** Include 8th-note triplets in the melody. */
  triplets?: boolean;
  /** Include sixteenth-note figures and syncopations. */
  busy?: boolean;
  /** Add transcribed piano/guitar/bass parts. */
  parts?: boolean;
  /** Melody register (MIDI of the melody's centre). */
  centre?: number;
  /** Leave the melody out. */
  noMelody?: boolean;
  /** Bars of instrumental intro before the singing starts. */
  intro?: number;
  seed?: number;
}

const WORDS = [
  'hold', 'on', 'to', 'the', 'light', 'we', 'are', 'run-ning', 'home', 'a-gain', 'and', 'the', 'night', 'is', 'young',
  'ev-ery', 'heart', 'beats', 'slow', 'when', 'you', 'sing', 'a-long', 'with', 'me', 'to-night', 'un-der', 'sky',
];

/** Syllable stream: "run-" continues into "ning". */
const SYLLABLES: string[] = WORDS.flatMap((w) => {
  const parts = w.split('-');
  return parts.map((p, i) => (i < parts.length - 1 ? `${p}-` : p));
});

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** A complete, valid Score built from a chord progression. */
export function makeScore(opts: FixtureOptions = {}): Score {
  const bpm = opts.bpm ?? 96;
  const num = opts.numerator ?? 4;
  const den = opts.denominator ?? 4;
  const beatTicks = (PPQ * 4) / den;
  const barTicks = beatTicks * num;
  const nBars = opts.bars ?? 16;
  const pickup = opts.pickup ?? 0;
  const secPerTick = 60 / (bpm * PPQ) / (den === 8 ? 1 : 1);
  const t0 = 0.5; // song starts half a second into the audio
  const rand = rng(opts.seed ?? 7);
  const tonic = opts.tonic ?? 'C';
  const mode = opts.mode ?? 'major';
  const progression = opts.progression ?? (mode === 'minor' ? ['Am', 'F', 'C', 'G'] : ['C', 'G', 'Am', 'F']);

  // ---- bars ----
  const bars: Bar[] = [];
  let tick = 0;
  const pushBar = (ticks: number, isPickup: boolean) => {
    const start = t0 + tick * secPerTick;
    const beats: number[] = [];
    for (let b = 0; b * beatTicks < ticks; b++) beats.push(start + b * beatTicks * secPerTick);
    bars.push({ index: bars.length, tick, ticks, start_s: start, end_s: start + ticks * secPerTick, beats_s: beats, pickup: isPickup });
    tick += ticks;
  };
  if (pickup > 0) pushBar(pickup, true);
  for (let i = 0; i < nBars; i++) pushBar(barTicks, false);
  const total = tick;
  const sec = (t: number) => t0 + t * secPerTick;

  // ---- chords ----
  const chords: ChordEvent[] = [];
  const first = pickup > 0 ? 1 : 0;
  for (let b = first; b < bars.length; b++) {
    const entry = progression[(b - first) % progression.length].split(/\s+/).filter(Boolean);
    const each = barTicks / entry.length;
    entry.forEach((sym, k) => {
      const t = bars[b].tick + k * each;
      const p = parseChordSymbol(sym);
      chords.push({
        tick: t,
        dur: each,
        start_s: sec(t),
        end_s: sec(t + each),
        symbol: p ? sym : 'N.C.',
        root: p ? p.root : null,
        quality: p ? p.suffix || 'maj' : '',
        bass: p?.bass ?? null,
        simple: p ? `${p.root}${simplifySuffix(p.suffix)}` : 'N.C.',
        confidence: 0.8,
      });
    });
  }
  if (pickup > 0) {
    chords.unshift({ tick: 0, dur: pickup, start_s: sec(0), end_s: sec(pickup), symbol: 'N.C.', root: null, quality: '', bass: null, simple: 'N.C.', confidence: 0.5 });
  }

  // ---- melody ----
  const melody: MelodyNote[] = [];
  const centre = opts.centre ?? 67;
  const scalePcs = mode === 'minor' ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
  const tonicPc = mod12(chordTones(`${tonic}`)?.rootPc ?? 0);
  const inScale = (m: number) => scalePcs.includes(mod12(m - tonicPc));
  const chordAt = (t: number) => {
    let c: ChordEvent | null = null;
    for (const ch of chords) if (ch.tick <= t && t < ch.tick + ch.dur) c = ch;
    return c;
  };
  const patterns: number[][] = [
    [480, 480, 480, 480],
    [240, 240, 480, 960],
    [720, 240, 480, 480],
    [480, 240, 240, 960],
  ];
  if (opts.busy) patterns.push([120, 120, 240, 480, 240, 240, 480], [240, 480, 240, 480, 480], [360, 120, 480, 960]);
  if (opts.triplets) patterns.push([160, 160, 160, 480, 960], [320, 160, 480, 960]);
  let syll = 0;
  let wordStart: { tick: number; start_s: number; text: string } | null = null;
  let pitch = centre;
  const lyricLines: LyricLine[] = [];
  let lineWords: LyricLine['words'] = [];
  const introBars = opts.intro ?? 0;
  const melodyStart = pickup > 0 ? 0 : (bars[introBars]?.tick ?? 0);
  if (!opts.noMelody) {
    let t = melodyStart;
    let phraseBars = 0;
    while (t < total - barTicks / 2) {
      const barIdx = bars.findIndex((b) => b.tick <= t && t < b.tick + b.ticks);
      const bar = bars[barIdx];
      let pattern =
        num % 3 === 0 && den === 8
          ? [720, 240, 240, 240, 720, 720].slice(0, Math.round(barTicks / 240))
          : patterns[Math.floor(rand() * patterns.length)];
      // A pickup bar is filled with eighths leading into bar 1.
      if (bar.pickup) pattern = new Array(Math.max(1, Math.floor(bar.ticks / 240))).fill(Math.min(240, bar.ticks));
      let off = t - bar.tick;
      for (const len of pattern) {
        if (off + len > bar.ticks || t >= total) break;
        const c = chordAt(t);
        const tones = c ? (chordTones(c.symbol)?.pcs ?? []) : [];
        // Mostly stepwise through the scale, landing on chord tones on strong beats.
        const strong = (t - bar.tick) % beatTicks === 0;
        const dir = pitch > centre + 5 ? -1 : pitch < centre - 5 ? 1 : rand() < 0.5 ? -1 : 1;
        let cand = pitch + dir * (rand() < 0.75 ? 1 : 3);
        while (!inScale(cand)) cand += dir;
        if (strong && tones.length) {
          for (let d = 0; d < 4; d++) {
            if (tones.includes(mod12(cand + d * dir)) && inScale(cand + d * dir)) {
              cand += d * dir;
              break;
            }
          }
        }
        pitch = cand;
        const restHere = rand() < 0.08;
        if (!restHere) {
          // "_" marks an occasional melisma (the previous syllable is held over this note).
          const melisma = melody.length > 0 && !SYLLABLES[(syll + SYLLABLES.length - 1) % SYLLABLES.length].endsWith('-') && rand() < 0.07;
          const lyric = melisma ? '_' : SYLLABLES[syll % SYLLABLES.length];
          const dur = len;
          melody.push({ tick: t, dur, midi: pitch, start_s: sec(t) + 0.01, end_s: sec(t + dur) - 0.02, cents: Math.round((rand() - 0.5) * 30), lyric, confidence: 0.85 });
          if (!melisma) {
            syll++;
            if (wordStart === null) wordStart = { tick: t, start_s: sec(t), text: '' };
            wordStart.text += lyric.replace(/-$/, '');
            if (!lyric.endsWith('-')) {
              lineWords.push({ text: wordStart.text, start_s: wordStart.start_s, end_s: sec(t + dur), tick: wordStart.tick, confidence: 0.8 });
              wordStart = null;
            }
          }
        }
        t += len;
        off += len;
      }
      if (t < bar.tick + bar.ticks) t = bar.tick + bar.ticks;
      phraseBars++;
      if (phraseBars >= 2 && lineWords.length && wordStart === null) {
        lyricLines.push({
          start_s: lineWords[0].start_s,
          end_s: lineWords[lineWords.length - 1].end_s,
          text: lineWords.map((w) => w.text).join(' '),
          words: lineWords,
        });
        lineWords = [];
        phraseBars = 0;
      }
    }
    if (lineWords.length) {
      lyricLines.push({ start_s: lineWords[0].start_s, end_s: lineWords[lineWords.length - 1].end_s, text: lineWords.map((w) => w.text).join(' '), words: lineWords });
    }
  }

  // ---- sections ----
  const sections: Section[] = [];
  const labels = ['Intro', 'Verse 1', 'Chorus', 'Verse 2', 'Chorus', 'Bridge', 'Outro'];
  const per = Math.max(2, Math.floor(nBars / 4));
  let sb = 0;
  for (let k = 0; sb < bars.length; k++) {
    const eb = Math.min(bars.length, k === 0 ? first + (introBars || per) : sb + per);
    sections.push({ label: labels[k % labels.length], start_bar: sb, end_bar: eb, start_s: bars[sb].start_s, end_s: bars[eb - 1].end_s });
    sb = eb;
  }

  // ---- parts ----
  const parts: Record<string, PartNote[]> = {};
  if (opts.parts) {
    const piano: PartNote[] = [];
    const guitar: PartNote[] = [];
    const bass: PartNote[] = [];
    for (const c of chords) {
      const tones = chordTones(c.symbol);
      if (!tones) continue;
      const root = 36 + mod12(tones.rootPc - 36);
      for (let t = c.tick; t < c.tick + c.dur; t += beatTicks) {
        const d = Math.min(beatTicks, c.tick + c.dur - t);
        bass.push({ tick: t, dur: d, midi: (t - c.tick) % (2 * beatTicks) === 0 ? root - 12 + 12 * Number(root - 12 < 28) : root - 5, velocity: 90, start_s: sec(t), end_s: sec(t + d) });
        // Piano: bass note + chord in the right hand, slightly overlapping (like a real transcription).
        piano.push({ tick: t, dur: d + 120, midi: root, velocity: 70, start_s: sec(t), end_s: sec(t + d) });
        tones.pcs.slice(0, 3).forEach((pc, k) =>
          piano.push({ tick: t, dur: d, midi: 60 + mod12(pc - 60) + (k === 0 ? 12 : 0), velocity: 60, start_s: sec(t), end_s: sec(t + d) }),
        );
        // Guitar: arpeggio in 8ths over the chord tones.
        for (let k = 0; k * 240 < d; k++) {
          const pc = tones.pcs[k % tones.pcs.length];
          guitar.push({ tick: t + k * 240, dur: 240, midi: 52 + mod12(pc - 52) + (k % 2) * 12, velocity: 70, start_s: sec(t + k * 240), end_s: sec(t + k * 240 + 240) });
        }
      }
    }
    parts.piano = piano;
    parts.guitar = guitar;
    parts.bass = bass;
  }

  return {
    version: 1,
    song_id: `fixture-${(opts.title ?? 'song').toLowerCase().replace(/\W+/g, '-')}`,
    title: opts.title ?? 'Fixture Song',
    duration_s: sec(total) + 1,
    ppq: 480,
    time_signature: { numerator: num, denominator: den },
    tempo_bpm: bpm,
    key: { tonic, mode, fifths: fifthsFor(tonic, mode), confidence: 0.9 },
    bars,
    sections,
    chords,
    melody,
    lyrics: lyricLines,
    parts,
    sources: { harmony: 'fixture', melody: 'fixture' },
    warnings: [],
  };
}

/** A short, hand-written score with known content for exact assertions. */
export function tinyScore(): Score {
  return makeScore({ title: 'Tiny', bars: 4, progression: ['C', 'Am', 'F', 'G7'], seed: 3 });
}
