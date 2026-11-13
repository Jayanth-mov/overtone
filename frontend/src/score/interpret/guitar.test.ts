import { describe, expect, it } from 'vitest';
import { BASS_TUNING, GUITAR_TUNING, bestShape, dbSuffixFor, searchCapo, shapePitches, shapesFor } from './guitar';
import { fingerEvents } from './fingering';
import { chordTones } from './chords';

describe('chord shapes', () => {
  it('finds the open shapes beginners know', () => {
    expect(bestShape('C')?.frets).toEqual([0, 1, 0, 2, 3, -1]);
    expect(bestShape('Am')?.frets).toEqual([0, 1, 2, 2, 0, -1]);
    expect(bestShape('G')?.frets).toEqual([3, 0, 0, 0, 2, 3]);
    expect(bestShape('E7')?.frets).toEqual([0, 0, 1, 0, 2, 0]);
  });

  it('rates barre chords harder than open chords', () => {
    const f = bestShape('F')!;
    const c = bestShape('C')!;
    expect(f.barres.length).toBeGreaterThan(0);
    expect(f.difficulty).toBeGreaterThan(c.difficulty + 2);
  });

  it('sounds the right pitch classes', () => {
    for (const sym of ['C', 'Am', 'G7', 'Dmaj7', 'Bm', 'F#m7b5', 'Esus4', 'Cadd9']) {
      const shape = bestShape(sym)!;
      const want = new Set(chordTones(sym)!.pcs);
      const got = new Set(shapePitches(shape, 0).map((m) => m % 12));
      for (const pc of got) expect(want.has(pc), `${sym}: ${pc}`).toBe(true);
    }
  });

  it('maps extended chords to the nearest shape chords-db has', () => {
    expect(dbSuffixFor('m7')).toBe('m7');
    expect(dbSuffixFor('')).toBe('major');
    expect(dbSuffixFor('7sus4')).toBe('7sus4');
    expect(dbSuffixFor('13b9')).not.toBe('');
  });

  it('uses slash-chord shapes when chords-db has them', () => {
    const shapes = shapesFor(7, '', 11); // G/B
    expect(shapes[0].name).toBe('G/B');
    const lowest = shapePitches(shapes[0], 0)[0] % 12;
    expect(lowest).toBe(11);
  });

  it('respects a fret limit when asked', () => {
    const s = bestShape('Bb', { maxFret: 4 });
    expect(Math.max(...s!.frets)).toBeLessThanOrEqual(4);
  });
});

describe('capo search', () => {
  const song = (symbols: string[]) => symbols.map((symbol) => ({ symbol, dur: 1920 }));

  it('keeps capo 0 for open-chord keys', () => {
    expect(searchCapo(song(['G', 'D', 'Em', 'C'])).capo).toBe(0);
    expect(searchCapo(song(['E', 'A', 'B7', 'E'])).capo).toBe(0);
  });

  it('moves flat keys into open shapes', () => {
    const r = searchCapo(song(['Bb', 'Eb', 'F', 'Gm']));
    expect(r.capo).toBeGreaterThan(0);
    // Bb with capo 3 = G shapes; capo 1 = A shapes. Both are open.
    expect([1, 3]).toContain(r.capo);
    expect(r.costs[r.capo]).toBeLessThan(r.costs[0]);
  });

  it('weights chords by duration', () => {
    // F (barre) lasts much longer than the open chords, so the capo should fix F.
    const r = searchCapo([
      { symbol: 'F', dur: 1920 * 8 },
      { symbol: 'C', dur: 480 },
    ]);
    expect(r.capo).toBeGreaterThan(0);
  });

  it('ignores N.C. and returns 0 without chords', () => {
    expect(searchCapo([{ symbol: 'N.C.', dur: 1920 }]).capo).toBe(0);
    expect(searchCapo([]).capo).toBe(0);
  });

  it('a larger per-fret penalty keeps the capo low', () => {
    const r = searchCapo(song(['D', 'A', 'Bm', 'G']), { fretPenalty: 0.35 });
    expect(r.capo).toBe(0);
  });
});

describe('tab fingering', () => {
  const opts = { tuning: GUITAR_TUNING, capo: 0, maxFret: 12, maxStretch: 4 };

  it('fingers a C major scale in first position', () => {
    const scale = [48, 50, 52, 53, 55, 57, 59, 60];
    const res = fingerEvents(scale.map((m) => ({ midis: [m] })), opts);
    expect(res.unplayable).toBe(0);
    const frets = res.positions.map((p) => p[0]!.fret);
    expect(Math.max(...frets)).toBeLessThanOrEqual(3);
    for (const [i, p] of res.positions.entries()) {
      const pos = p[0]!;
      expect(GUITAR_TUNING[pos.string - 1] + pos.fret).toBe(scale[i]);
    }
  });

  it('keeps a melody in position instead of sliding along one string', () => {
    const line = [67, 69, 71, 72, 74, 76, 74, 72, 71, 69, 67];
    const res = fingerEvents(line.map((m) => ({ midis: [m] })), opts);
    const pos = res.positions.map((p) => p[0]!);
    // Uses more than one string and never jumps more than a hand span between notes.
    expect(new Set(pos.map((p) => p.string)).size).toBeGreaterThan(1);
    for (let i = 1; i < pos.length; i++) expect(Math.abs(pos[i].fret - pos[i - 1].fret)).toBeLessThanOrEqual(5);
    // The four-fret window moves at most twice (up to the top note and back).
    let shifts = 0;
    let lo = pos[0].fret;
    let hi = pos[0].fret;
    for (const p of pos.slice(1)) {
      lo = Math.min(lo, p.fret);
      hi = Math.max(hi, p.fret);
      if (hi - lo > 4) {
        shifts++;
        lo = hi = p.fret;
      }
    }
    expect(shifts).toBeLessThanOrEqual(2);
  });

  it('puts chord notes on distinct strings, higher notes on higher strings', () => {
    const chord = [48, 52, 55, 60, 64]; // C major, open
    const res = fingerEvents([{ midis: chord }], opts);
    const pos = res.positions[0].map((p) => p!);
    expect(new Set(pos.map((p) => p.string)).size).toBe(chord.length);
    for (let i = 1; i < pos.length; i++) expect(pos[i].string).toBeLessThan(pos[i - 1].string);
    const fretted = pos.map((p) => p.fret).filter((f) => f > 0);
    expect(Math.max(...fretted) - Math.min(...fretted)).toBeLessThanOrEqual(4);
  });

  it('reports notes no string can play', () => {
    const res = fingerEvents([{ midis: [30] }, { midis: [60] }], opts);
    expect(res.positions[0][0]).toBeNull();
    expect(res.positions[1][0]).not.toBeNull();
    expect(res.unplayable).toBe(1);
  });

  it('counts frets from the capo', () => {
    const res = fingerEvents([{ midis: [42] }], { ...opts, capo: 2 }); // F#2 = open low E with capo 2
    expect(res.positions[0][0]).toEqual({ string: 6, fret: 0 });
  });

  it('fingers bass lines on a 4-string bass', () => {
    const line = [28, 33, 38, 43, 45, 40];
    const res = fingerEvents(line.map((m) => ({ midis: [m] })), { tuning: BASS_TUNING, capo: 0, maxFret: 5 });
    expect(res.unplayable).toBe(0);
    for (const p of res.positions) expect(p[0]!.fret).toBeLessThanOrEqual(5);
  });
});
