import { describe, expect, it } from 'vitest';
import guitarDb from '@tombatossals/chords-db/lib/guitar.json';
import { analyserSpectrumDb } from '../audio/fft';
import { midiToHz } from '../music';
import { checkChord, chordPitchClasses, parseChordSymbol, spectrumToChroma } from './chroma';
import { GuitarScorer, type ChordTarget, type ChromaFrame } from './guitar';

const SR = 48000;
const FFT = 16384;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A strummed steel-string chord as a laptop microphone hears it: each string
 * has a 1/h harmonic series shaped by the pluck position (notches near every
 * 5th harmonic), slight inharmonicity and detuning, the mic's bass roll-off,
 * random phases and a noise floor.
 */
interface StrumOptions {
  noiseDb?: number;
  level?: number;
  /** Microphone bass roll-off corner (Hz). */
  micHz?: number;
  /** Range of pluck positions (fraction of the string); small = bright. */
  pluck?: [number, number];
  /** Max tuning error per string (cents). */
  detune?: number;
}

function strum(midis: number[], seed = 1, opts: StrumOptions = {}): Float64Array {
  const r = rng(seed);
  const n = FFT;
  const x = new Float64Array(n);
  const micHz = opts.micHz ?? 140;
  const [p0, p1] = opts.pluck ?? [0.18, 0.24];
  const detune = opts.detune ?? 8;
  for (const m of midis) {
    const f0 = midiToHz(m) * 2 ** (((r() - 0.5) * 2 * detune) / 1200);
    const amp = 0.6 + 0.4 * r();
    const pluck = p0 + (p1 - p0) * r();
    for (let h = 1; h <= 14; h++) {
      const f = h * f0 * Math.sqrt(1 + 1e-4 * h * h);
      if (f > SR / 2 - 1000) break;
      const shape = Math.abs(Math.sin(Math.PI * h * pluck)) / h;
      const mic = (f / micHz) ** 2 / (1 + (f / micHz) ** 2);
      const a = amp * shape * mic;
      const ph = 2 * Math.PI * r();
      const w = (2 * Math.PI * f) / SR;
      for (let i = 0; i < n; i++) x[i] += a * Math.sin(w * i + ph);
    }
  }
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(x[i]));
  const level = opts.level ?? 0.3;
  const noise = 10 ** ((opts.noiseDb ?? -65) / 20);
  for (let i = 0; i < n; i++) x[i] = (x[i] / (peak || 1)) * level + noise * (r() * 2 - 1) * Math.sqrt(3);
  return x;
}

type DbChord = { key: string; suffix: string; positions: { midi: number[] }[] };
const db = guitarDb as unknown as { chords: Record<string, DbChord[]> };

/** First (open-position) voicing from chords-db. */
function voicing(key: string, suffix: string): number[] {
  const list = db.chords[key.replace('#', 'sharp')];
  const c = list.find((x) => x.suffix === suffix);
  if (!c) throw new Error(`no voicing ${key}${suffix}`);
  return c.positions[0].midi;
}

function chromaOf(midis: number[], seed = 1) {
  return spectrumToChroma(analyserSpectrumDb(strum(midis, seed), FFT), SR);
}

function passes(midis: number[], symbol: string, seed = 1): boolean {
  const parsed = parseChordSymbol(symbol);
  if (!parsed) throw new Error(`bad symbol ${symbol}`);
  return checkChord(chromaOf(midis, seed).chroma, parsed.pcs, { root: parsed.root }).pass;
}

const CHORDS: [symbol: string, key: string, suffix: string][] = [
  ['C', 'C', 'major'],
  ['G', 'G', 'major'],
  ['D', 'D', 'major'],
  ['A', 'A', 'major'],
  ['E', 'E', 'major'],
  ['F', 'F', 'major'],
  ['Am', 'A', 'minor'],
  ['Em', 'E', 'minor'],
  ['Dm', 'D', 'minor'],
  ['Bm', 'B', 'minor'],
  ['G7', 'G', '7'],
  ['B7', 'B', '7'],
  ['Cmaj7', 'C', 'maj7'],
  ['Am7', 'A', 'm7'],
];

/** For each played chord, targets that must NOT pass. */
const CONFUSIONS: Record<string, string[]> = {
  C: ['Am', 'Em', 'F', 'G', 'Cm', 'A'],
  G: ['Em', 'C', 'D', 'Bm', 'Gm'],
  D: ['Bm', 'G', 'Dm', 'A', 'F#m'],
  A: ['Am', 'D', 'E', 'F#m'],
  E: ['Em', 'A', 'C#m', 'B'],
  F: ['Dm', 'Am', 'C', 'Fm', 'Bb'],
  Am: ['C', 'F', 'A', 'Dm', 'Em'],
  Em: ['G', 'C', 'E', 'Am'],
  Dm: ['F', 'D', 'Bb', 'Am'],
  Bm: ['D', 'G', 'B', 'Em'],
};

describe('chordPitchClasses', () => {
  it('parses common symbols to sounding pitch classes', () => {
    expect(chordPitchClasses('C')).toEqual([0, 4, 7]);
    expect(chordPitchClasses('Am7')).toEqual([0, 4, 7, 9]);
    expect(chordPitchClasses('G/B')).toEqual([2, 7, 11]);
    expect(chordPitchClasses('F#m7b5')).toEqual([0, 4, 6, 9]);
    expect(chordPitchClasses('Bbsus4')).toEqual([3, 5, 10]);
    expect(chordPitchClasses('C5')).toEqual([0, 7]);
    expect(chordPitchClasses('Ebm')).toEqual([3, 6, 10]);
    expect(chordPitchClasses('D/F#')).toEqual([2, 6, 9]);
  });
  it('understands score qualities and Harte labels', () => {
    expect(chordPitchClasses('Chdim7')).toEqual([0, 3, 6, 10]);
    expect(chordPitchClasses('Cø7')).toEqual([0, 3, 6, 10]);
    expect(chordPitchClasses('A:min7')).toEqual([0, 4, 7, 9]);
    expect(chordPitchClasses('Cmmaj7')).toEqual([0, 3, 7, 11]);
    expect(chordPitchClasses('C♯m')).toEqual([1, 4, 8]);
  });
  it('returns null for no-chord symbols', () => {
    expect(chordPitchClasses('N.C.')).toBeNull();
    expect(chordPitchClasses('N')).toBeNull();
    expect(chordPitchClasses('')).toBeNull();
  });
});

describe('spectrumToChroma + checkChord on synthetic guitar spectra', () => {
  for (const [symbol, key, suffix] of CHORDS) {
    it(`a strummed ${symbol} passes as ${symbol}`, () => {
      for (const seed of [1, 2, 3]) expect(passes(voicing(key, suffix), symbol, seed), `seed ${seed}`).toBe(true);
    });
  }

  for (const [played, wrong] of Object.entries(CONFUSIONS)) {
    const [, key, suffix] = CHORDS.find(([s]) => s === played) as [string, string, string];
    it(`a strummed ${played} does not pass as ${wrong.join(', ')}`, () => {
      for (const target of wrong) {
        for (const seed of [1, 2]) expect(passes(voicing(key, suffix), target, seed), `${played} as ${target} (seed ${seed})`).toBe(false);
      }
    });
  }

  it('is lenient with a triad played for a seventh chord, not the reverse', () => {
    expect(passes(voicing('A', 'minor'), 'Am7')).toBe(true); // 3 of 4 tones, nothing foreign
    expect(passes(voicing('G', 'major'), 'G7')).toBe(true);
  });

  it('accepts a partial strum that still has 60 % of the tones', () => {
    // Only the top three strings of the C shape: G3 C4 E4.
    expect(passes([55, 60, 64], 'C')).toBe(true);
    // Root and fifth only: 2 of 3.
    expect(passes([45, 52, 57], 'Am')).toBe(true);
  });

  it('rejects a single note', () => {
    expect(passes([57], 'Am')).toBe(false);
    expect(passes([48], 'C')).toBe(false);
  });

  it('finds nothing in silence or in a noise floor', () => {
    const silent = spectrumToChroma(analyserSpectrumDb(new Float64Array(FFT), FFT), SR);
    expect(silent.energy).toBe(0);
    expect(checkChord(silent.chroma, [0, 4, 7]).pass).toBe(false);
    const r = rng(9);
    const noise = Float64Array.from({ length: FFT }, () => (r() * 2 - 1) * 0.003);
    const res = spectrumToChroma(analyserSpectrumDb(noise, FFT), SR);
    expect(checkChord(res.chroma, [0, 4, 7]).pass).toBe(false);
  });

  it('reports present, missing and foreign pitch classes', () => {
    const res = checkChord(chromaOf(voicing('C', 'major')).chroma, [9, 0, 4]); // played C, target Am
    expect(res.pass).toBe(false);
    expect(res.present).toEqual(expect.arrayContaining([0, 4]));
    expect(res.missing).toContain(9);
    expect(res.foreign).toContain(7);
  });

  it('suppresses overtones that would look like foreign notes', () => {
    // G major: B2's 3rd harmonic is F#, D3's 3rd harmonic is A. Neither may look strong.
    const c = chromaOf(voicing('G', 'major')).chroma;
    expect(c[6]).toBeLessThan(0.35); // F#
    expect(c[9]).toBeLessThan(0.35); // A
    expect(Math.max(c[7], c[11], c[2])).toBe(1);
  });
});

describe('chord check robustness (regression sweep)', () => {
  const TRIADS = ['C', 'Cm', 'C#', 'C#m', 'D', 'Dm', 'Eb', 'Ebm', 'E', 'Em', 'F', 'Fm', 'F#', 'F#m', 'G', 'Gm', 'Ab', 'Abm', 'A', 'Am', 'Bb', 'Bbm', 'B', 'Bm'];
  const CONDITIONS: [string, StrumOptions][] = [
    ['laptop mic', { micHz: 260, pluck: [0.15, 0.25], noiseDb: -55, detune: 12 }],
    ['bright pluck', { micHz: 180, pluck: [0.08, 0.13], noiseDb: -60, detune: 10 }],
  ];
  for (const [name, opts] of CONDITIONS) {
    it(`passes correct chords and rejects wrong triads with a ${name}`, () => {
      let own = 0;
      let ownN = 0;
      let wrong = 0;
      let wrongN = 0;
      for (const [symbol, key, suffix] of CHORDS) {
        const me = parseChordSymbol(symbol)!;
        const list = db.chords[key.replace('#', 'sharp')].find((c) => c.suffix === suffix)!;
        for (const pos of list.positions.slice(0, 2)) {
          const c = spectrumToChroma(analyserSpectrumDb(strum(pos.midi, 11, opts), FFT), SR).chroma;
          ownN++;
          if (checkChord(c, me.pcs, { root: me.root }).pass) own++;
          for (const t of TRIADS) {
            const p = parseChordSymbol(t)!;
            if (p.root === me.root && p.pcs.every((x) => me.pcs.includes(x))) continue; // a subset of the played chord
            wrongN++;
            if (checkChord(c, p.pcs, { root: p.root }).pass) wrong++;
          }
        }
      }
      expect(own / ownN).toBeGreaterThanOrEqual(0.95);
      expect(wrong / wrongN).toBeLessThanOrEqual(0.02);
      // ~1-2 s on a quiet machine, 9 s seen under heavy load: not a hang.
    }, 30_000);
  }
});

describe('checkChord rule', () => {
  it('needs 60 % of the tones and no strong foreign tone', () => {
    const chroma = new Float64Array(12);
    chroma[0] = 1;
    chroma[4] = 0.5;
    expect(checkChord(chroma, [0, 4, 7]).pass).toBe(true); // 2/3
    chroma[4] = 0.1;
    expect(checkChord(chroma, [0, 4, 7]).pass).toBe(false); // 1/3
    chroma[4] = 0.5;
    chroma[9] = 0.7;
    expect(checkChord(chroma, [0, 4, 7]).pass).toBe(false); // strong A
    chroma[9] = 0.25;
    expect(checkChord(chroma, [0, 4, 7]).pass).toBe(true); // weak A is tolerated
    // The root is required when given.
    chroma[9] = 0;
    chroma[0] = 0.1;
    chroma[4] = 1;
    chroma[7] = 0.8;
    expect(checkChord(chroma, [0, 4, 7]).pass).toBe(true);
    expect(checkChord(chroma, [0, 4, 7], { root: 0 })).toMatchObject({ pass: false, rootMissing: true });
    // Four-note chord: 3 of 4 = 75 % passes, 2 of 4 = 50 % does not.
    const c7 = new Float64Array(12);
    c7[0] = 1;
    c7[4] = 0.6;
    c7[7] = 0.6;
    expect(checkChord(c7, [0, 4, 7, 10]).pass).toBe(true);
    c7[7] = 0;
    expect(checkChord(c7, [0, 4, 7, 10]).pass).toBe(false);
  });
});

describe('GuitarScorer', () => {
  const target = (start: number, end: number, symbol: string): ChordTarget => ({
    start,
    end,
    symbol,
    shape: symbol,
    pcs: chordPitchClasses(symbol) ?? [],
    root: parseChordSymbol(symbol)?.root ?? null,
    scored: true,
  });
  const chords = [target(1, 3, 'C'), target(3, 5, 'Am'), target(5, 7, 'G'), { ...target(7, 8, 'C'), scored: false }];
  const chromaFor: Record<string, Float64Array> = {
    C: chromaOf(voicing('C', 'major')).chroma,
    Am: chromaOf(voicing('A', 'minor')).chroma,
    G: chromaOf(voicing('G', 'major')).chroma,
  };

  function feed(s: GuitarScorer, play: (song: number) => string | null, from = 0, to = 8.5, t0 = 50) {
    for (let k = 0; ; k++) {
      const song = from + k * 0.04;
      if (song > to) break;
      const ch = play(song);
      const f: ChromaFrame = {
        t: t0 + k * 0.04,
        song,
        chroma: ch ? chromaFor[ch] : new Float64Array(12),
        levelDb: ch ? -25 : -80,
        speed: 1,
        playing: true,
      };
      s.push(f);
    }
    s.finalizeUntil(to);
  }

  it('passes chords that are played and fails the rest', () => {
    const s = new GuitarScorer(chords);
    // Correct C, wrong chord (C) over Am, silence over G (from before its early window).
    feed(s, (song) => (song < 3 ? 'C' : song < 4.8 ? 'C' : null));
    expect(s.chords.map((c) => c.status)).toEqual(['pass', 'fail', 'fail', 'unscored']);
    expect(s.chords[1].heard).toBe(true);
    expect(s.chords[2].heard).toBe(false);
    expect(s.summary()).toMatchObject({ judged: 3, passes: 1, fails: 2 });
  });

  it('records how long after the change the chord was first right', () => {
    const s = new GuitarScorer(chords);
    feed(s, (song) => (song < 3.2 ? 'C' : song < 5 ? 'Am' : 'G'));
    expect(s.chords.slice(0, 3).map((c) => c.status)).toEqual(['pass', 'pass', 'pass']);
    expect(s.chords[1].passMs).toBeGreaterThan(150);
    expect(s.chords[1].passMs).toBeLessThan(300);
    // Changing to G 100 ms early counts (the window opens 150 ms early).
    const early = new GuitarScorer(chords);
    feed(early, (song) => (song < 3 ? 'C' : song < 4.9 ? 'Am' : 'G'));
    expect(early.chords[2].status).toBe('pass');
    expect(early.chords[2].passMs).toBeLessThan(0);
  });

  it('re-opens chords after a loop back', () => {
    const s = new GuitarScorer(chords);
    feed(s, (song) => (song < 3 ? 'C' : song < 5 ? 'Am' : 'G'), 0, 6.5, 50);
    expect(s.chords[0].status).toBe('pass');
    feed(s, () => null, 0.5, 5.5, 200);
    expect(s.chords[0].status).toBe('fail');
    expect(s.chords[1].status).toBe('fail');
    expect(s.chords[2].status).toBe('pending');
  });
});

describe('GuitarScorer loop restriction', () => {
  const targets: ChordTarget[] = ['C', 'G', 'Am', 'F'].map((symbol, i) => {
    const parsed = parseChordSymbol(symbol)!;
    return { start: i * 2, end: i * 2 + 2, symbol, shape: symbol, pcs: parsed.pcs, root: parsed.root, scored: true };
  });
  const frame = (song: number, t: number): ChromaFrame => ({ t, song, chroma: new Float64Array(12), levelDb: -90, speed: 1, playing: true });

  it('keeps chords outside the loop skipped when it wraps, and judges them again when it is switched off', () => {
    const g = new GuitarScorer(targets);
    g.restrictTo(2, 4);
    let t = 0;
    for (let s = 1.9; s < 4; s += 0.04) g.push(frame(s, (t += 0.04)));
    // Wrap to 2.0 and play through again.
    for (let s = 2.0; s < 3; s += 0.04) g.push(frame(s, (t += 0.04)));
    expect(g.chords.map((c) => c.status)).toEqual(['skipped', 'pending', 'skipped', 'skipped']);
    g.unrestrict(3);
    expect(g.restriction).toBeNull();
    for (let s = 3.0; s < 8.1; s += 0.04) g.push(frame(s, (t += 0.04)));
    expect(g.chords.map((c) => c.status)).toEqual(['skipped', 'fail', 'fail', 'fail']);
  });
});
