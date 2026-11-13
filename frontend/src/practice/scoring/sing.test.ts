import { describe, expect, it } from 'vitest';
import { midiToHz } from '../music';
import { meanDeviationCents, SingScorer, TOLERANCE_CENTS, type SingTarget, type SungFrame } from './sing';

const HOP = 0.01;

/** A short melody: A4, C5, (rest), E4, G4. */
const MELODY: SingTarget[] = [
  { start: 0.5, end: 1.5, midi: 69, lyric: 'la', scored: true },
  { start: 1.5, end: 2.0, midi: 72, lyric: 'la', scored: true },
  { start: 2.5, end: 3.5, midi: 64, lyric: 'la', scored: true },
  { start: 3.5, end: 4.0, midi: 67, lyric: 'la', scored: true },
];

/**
 * Pitch frames every 10 ms of real time while the song plays from `from` to
 * `to` at `speed`; `pitch(song, t)` returns a fractional MIDI pitch or null.
 */
function frames(
  pitch: (song: number, t: number) => number | null,
  opts: { from?: number; to?: number; speed?: number; t0?: number } = {},
): SungFrame[] {
  const from = opts.from ?? 0;
  const to = opts.to ?? 4.5;
  const speed = opts.speed ?? 1;
  const t0 = opts.t0 ?? 100;
  const out: SungFrame[] = [];
  for (let k = 0; ; k++) {
    const t = t0 + k * HOP;
    const song = from + k * HOP * speed;
    if (song > to) break;
    const p = pitch(song, t);
    out.push({ t, song, hz: p === null ? 0 : midiToHz(p), speed, playing: true });
  }
  return out;
}

function targetMidi(song: number, melody = MELODY): number | null {
  const n = melody.find((m) => song >= m.start && song < m.end);
  return n ? n.midi : null;
}

function run(fs: SungFrame[], tolerance = TOLERANCE_CENTS.normal, melody = MELODY): SingScorer {
  const s = new SingScorer(melody, { toleranceCents: tolerance });
  for (const f of fs) s.push(f);
  s.flush();
  s.finalizeUntil(fs[fs.length - 1].song);
  return s;
}

const statuses = (s: SingScorer) => s.notes.map((n) => n.status);

describe('SingScorer', () => {
  it('hits every note sung on pitch', () => {
    const s = run(frames((song) => targetMidi(song)));
    expect(statuses(s)).toEqual(['hit', 'hit', 'hit', 'hit']);
    expect(s.summary()).toMatchObject({ judged: 4, hits: 4, misses: 0, accuracy: 1 });
    expect(s.summary().meanAbsCents).toBeLessThan(1);
  });

  it('misses every note when nothing is sung', () => {
    const s = run(frames(() => null));
    expect(statuses(s)).toEqual(['miss', 'miss', 'miss', 'miss']);
    expect(s.summary().accuracy).toBe(0);
  });

  it('accepts vibrato around the target even at the strict tolerance', () => {
    // ±50 cents at 5.5 Hz: the raw pitch is outside ±25 cents two thirds of the time.
    const vib = (song: number, t: number) => {
      const m = targetMidi(song);
      return m === null ? null : m + 0.5 * Math.sin(2 * Math.PI * 5.5 * t);
    };
    expect(statuses(run(frames(vib), TOLERANCE_CENTS.normal))).toEqual(['hit', 'hit', 'hit', 'hit']);
    expect(statuses(run(frames(vib), TOLERANCE_CENTS.strict))).toEqual(['hit', 'hit', 'hit', 'hit']);
    // A wide operatic vibrato (±90 cents) still centres on the note.
    const wide = (song: number, t: number) => {
      const m = targetMidi(song);
      return m === null ? null : m + 0.9 * Math.sin(2 * Math.PI * 6 * t);
    };
    expect(statuses(run(frames(wide), TOLERANCE_CENTS.normal))).toEqual(['hit', 'hit', 'hit', 'hit']);
  });

  it('does not let vibrato hide a note sung flat', () => {
    // Vibrato centred 80 cents flat: wrong at normal tolerance, fine at easy.
    const flatVib = (song: number, t: number) => {
      const m = targetMidi(song);
      return m === null ? null : m - 0.8 + 0.4 * Math.sin(2 * Math.PI * 5.5 * t);
    };
    expect(statuses(run(frames(flatVib), TOLERANCE_CENTS.normal))).toEqual(['miss', 'miss', 'miss', 'miss']);
    expect(statuses(run(frames(flatVib), TOLERANCE_CENTS.easy))).toEqual(['hit', 'hit', 'hit', 'hit']);
  });

  it('folds octaves: singing an octave (or two) away is a hit', () => {
    const down = run(frames((song) => (targetMidi(song) === null ? null : (targetMidi(song) as number) - 12)));
    expect(statuses(down)).toEqual(['hit', 'hit', 'hit', 'hit']);
    const up2 = run(frames((song) => (targetMidi(song) === null ? null : (targetMidi(song) as number) + 24)));
    expect(statuses(up2)).toEqual(['hit', 'hit', 'hit', 'hit']);
  });

  it('survives pitch-tracker octave jumps in the middle of a note', () => {
    let k = 0;
    const glitchy = (song: number) => {
      const m = targetMidi(song);
      if (m === null) return null;
      k++;
      // Every 4th frame the tracker reports the octave below, every 7th the octave above.
      if (k % 4 === 0) return m - 12;
      if (k % 7 === 0) return m + 12;
      return m + 0.1;
    };
    expect(statuses(run(frames(glitchy), TOLERANCE_CENTS.strict))).toEqual(['hit', 'hit', 'hit', 'hit']);
  });

  it('applies the tolerance presets to a constant offset', () => {
    const off = (cents: number) => (song: number) => {
      const m = targetMidi(song);
      return m === null ? null : m + cents / 100;
    };
    // 70 cents sharp: easy only.
    expect(statuses(run(frames(off(70)), TOLERANCE_CENTS.easy))).toEqual(['hit', 'hit', 'hit', 'hit']);
    expect(statuses(run(frames(off(70)), TOLERANCE_CENTS.normal))).toEqual(['miss', 'miss', 'miss', 'miss']);
    // 35 cents flat: easy and normal, not strict.
    expect(statuses(run(frames(off(-35)), TOLERANCE_CENTS.normal))).toEqual(['hit', 'hit', 'hit', 'hit']);
    expect(statuses(run(frames(off(-35)), TOLERANCE_CENTS.strict))).toEqual(['miss', 'miss', 'miss', 'miss']);
    // A wrong note (a major third up) is wrong at every tolerance.
    expect(statuses(run(frames(off(400)), TOLERANCE_CENTS.easy))).toEqual(['miss', 'miss', 'miss', 'miss']);
    // A tritone is the furthest folded error and must never wrap into a hit.
    expect(statuses(run(frames(off(600)), TOLERANCE_CENTS.easy))).toEqual(['miss', 'miss', 'miss', 'miss']);
  });

  it('needs about 40 % of the duration on pitch', () => {
    const note: SingTarget[] = [{ start: 1, end: 2, midi: 60, lyric: null, scored: true }];
    const partial = (fraction: number) =>
      frames((song) => (song >= 1 && song < 1 + fraction ? 60 : song >= 1 && song < 2 ? 63 : null), { to: 2.5 });
    expect(run(partial(0.3), 50, note).notes[0].status).toBe('miss');
    expect(run(partial(0.5), 50, note).notes[0].status).toBe('hit');
    const s = run(partial(0.5), 50, note);
    expect(s.notes[0].inTolerance).toBeGreaterThan(0.4);
    expect(s.notes[0].inTolerance).toBeLessThan(0.6);
  });

  it('marks a hit as soon as enough of the note was sung, before the note ends', () => {
    const note: SingTarget[] = [{ start: 1, end: 3, midi: 60, lyric: null, scored: true }];
    const s = new SingScorer(note, { toleranceCents: 50 });
    let hitAt: number | null = null;
    s.onChange = (_i, st) => {
      if (st.status === 'hit' && hitAt === null) hitAt = s.scoredUntil;
    };
    for (const f of frames((song) => (song >= 1 && song < 3 ? 60 : null), { to: 3.5 })) s.push(f);
    expect(hitAt).not.toBeNull();
    // 40 % of 2 s after the start, plus the smoothing look-ahead.
    expect(hitAt as unknown as number).toBeGreaterThan(1.75);
    expect(hitAt as unknown as number).toBeLessThan(1.95);
  });

  it('reports the onset timing of the first in-tune frame', () => {
    const note: SingTarget[] = [{ start: 1, end: 2, midi: 60, lyric: null, scored: true }];
    const s = run(frames((song) => (song >= 1.08 && song < 2 ? 60 : null), { to: 2.5 }), 50, note);
    expect(s.notes[0].status).toBe('hit');
    expect(s.notes[0].onsetMs).toBeGreaterThan(60);
    expect(s.notes[0].onsetMs).toBeLessThan(100);
  });

  it('scores the same at half speed (frames are denser in song time)', () => {
    const slow = frames((song) => targetMidi(song), { speed: 0.5 });
    expect(statuses(run(slow))).toEqual(['hit', 'hit', 'hit', 'hit']);
    const slowOff = frames((song) => (targetMidi(song) === null ? null : (targetMidi(song) as number) + 0.7), { speed: 0.5 });
    expect(statuses(run(slowOff))).toEqual(['miss', 'miss', 'miss', 'miss']);
  });

  it('re-opens notes when the song loops back, keeping the latest attempt', () => {
    const first = frames((song) => targetMidi(song), { from: 0, to: 4.2, t0: 10 });
    // Loop back to 0.2 s and sing everything a major third too high.
    const second = frames((song) => (targetMidi(song) === null ? null : (targetMidi(song) as number) + 4), {
      from: 0.2,
      to: 4.2,
      t0: 10 + first.length * HOP,
    });
    const s = run([...first, ...second]);
    expect(statuses(s)).toEqual(['miss', 'miss', 'miss', 'miss']);
  });

  it('skips (does not judge) notes jumped over by a forward seek', () => {
    const a = frames((song) => targetMidi(song), { from: 0, to: 1.6, t0: 10 });
    const b = frames((song) => targetMidi(song), { from: 3.6, to: 4.2, t0: 10 + a.length * HOP });
    const s = run([...a, ...b]);
    expect(s.notes[0].status).toBe('hit');
    expect(s.notes[1].status).toBe('skipped'); // interrupted mid-note
    expect(s.notes[2].status).toBe('skipped'); // jumped over
    expect(s.notes[3].status).toBe('hit'); // landed inside it, still sung long enough
    expect(s.summary().judged).toBe(2);
  });

  it('judges a note a forward seek lands in only while most of it is still ahead', () => {
    // E4 (2.5–3.5): landing at 2.6 leaves 90 % of it to sing, so it is judged.
    const a = frames((song) => targetMidi(song), { from: 0, to: 2.1, t0: 10 });
    const b = frames((song) => targetMidi(song), { from: 2.6, to: 4.2, t0: 10 + a.length * HOP });
    expect(statuses(run([...a, ...b]))).toEqual(['hit', 'hit', 'hit', 'hit']);
    // Landing at 2.9 leaves only 60 %: no fair chance, so it is skipped rather than judged.
    const c = frames(() => null, { from: 2.9, to: 4.2, t0: 10 + a.length * HOP });
    const s = run([...a, ...c]);
    expect(statuses(s)).toEqual(['hit', 'hit', 'skipped', 'miss']);
  });

  it('ignores frames while paused and resumes cleanly', () => {
    const before = frames((song) => targetMidi(song), { from: 0, to: 1.0, t0: 10 });
    const paused: SungFrame[] = Array.from({ length: 200 }, (_, k) => ({
      t: 10 + before.length * HOP + k * HOP,
      song: 1.0,
      hz: midiToHz(80),
      speed: 1,
      playing: false,
    }));
    const after = frames((song) => targetMidi(song), { from: 1.0, to: 4.2, t0: 10 + (before.length + 200) * HOP });
    const s = run([...before, ...paused, ...after]);
    expect(statuses(s)).toEqual(['hit', 'hit', 'hit', 'hit']);
  });

  it('never judges low-confidence (unscored) notes', () => {
    const melody = MELODY.map((m, i) => ({ ...m, scored: i !== 1 }));
    const s = run(frames(() => null), 50, melody);
    expect(statuses(s)).toEqual(['miss', 'unscored', 'miss', 'miss']);
    expect(s.summary().judged).toBe(3);
  });

  it('uses the new tolerance for frames after a change', () => {
    const s = new SingScorer(MELODY, { toleranceCents: TOLERANCE_CENTS.strict });
    const fs = frames((song) => (targetMidi(song) === null ? null : (targetMidi(song) as number) + 0.4));
    for (const f of fs) {
      if (f.song >= 2.2) s.setTolerance(TOLERANCE_CENTS.normal);
      s.push(f);
    }
    s.flush();
    s.finalizeUntil(4.5);
    expect(statuses(s)).toEqual(['miss', 'miss', 'hit', 'hit']);
  });
});

describe('SingScorer take boundaries', () => {
  it('does not judge notes that ended before the take started', () => {
    const s = run(frames((song) => targetMidi(song), { from: 2.2, to: 4.5 }));
    expect(statuses(s)).toEqual(['skipped', 'skipped', 'hit', 'hit']);
    expect(s.summary().judged).toBe(2);
  });

  it('only judges notes inside a looped range', () => {
    const s = new SingScorer(MELODY, { toleranceCents: 50 });
    s.restrictTo(1.5, 3.5);
    for (const f of frames(() => null, { from: 1.4, to: 3.6 })) s.push(f);
    s.flush();
    s.finalizeUntil(3.6);
    expect(statuses(s)).toEqual(['skipped', 'miss', 'miss', 'skipped']);
  });

  it('does not judge a note that was mostly over when the take started', () => {
    // Practice pressed with the playhead 0.6 s into A4 (0.5–1.5): 40 % of it is left.
    const s = run(frames(() => null, { from: 1.1, to: 4.5 }));
    expect(statuses(s)).toEqual(['skipped', 'miss', 'miss', 'miss']);
    // Started just after a note began, the note is judged normally.
    const t = run(frames((song) => targetMidi(song), { from: 0.55, to: 4.5 }));
    expect(statuses(t)).toEqual(['hit', 'hit', 'hit', 'hit']);
  });

  it('keeps the loop limit when the loop wraps (notes outside stay skipped)', () => {
    const s = new SingScorer(MELODY, { toleranceCents: 50 });
    s.restrictTo(1.5, 3.5);
    // Two passes through the loop, singing everything in tune.
    const first = frames((song) => targetMidi(song), { from: 1.4, to: 3.49, t0: 10 });
    const second = frames((song) => targetMidi(song), { from: 1.5, to: 3.49, t0: 10 + first.length * HOP });
    for (const f of [...first, ...second]) s.push(f);
    s.flush();
    s.finalizeUntil(3.5);
    expect(statuses(s)).toEqual(['skipped', 'hit', 'hit', 'skipped']);
    expect(s.summary().judged).toBe(2);
  });

  it('skips a note that sticks out of the looped range too far to be sung inside it', () => {
    // E4 (2.5–3.5) has only half of it inside a loop that starts at 3.0.
    const s = new SingScorer(MELODY, { toleranceCents: 50 });
    s.restrictTo(3.0, 4.0);
    expect(statuses(s)).toEqual(['skipped', 'skipped', 'skipped', 'pending']);
    // A loop that keeps 80 % of it inside still judges it.
    const t = new SingScorer(MELODY, { toleranceCents: 50 });
    t.restrictTo(2.7, 4.0);
    expect(t.notes[2].status).toBe('pending');
  });

  it('judges the rest of the song again when the loop is switched off mid-take', () => {
    const s = new SingScorer(MELODY, { toleranceCents: 50 });
    s.restrictTo(0.5, 2.0);
    const looped = frames((song) => targetMidi(song), { from: 0.4, to: 2.2, t0: 10 });
    for (const f of looped) s.push(f);
    expect(statuses(s).slice(2)).toEqual(['skipped', 'skipped']);
    s.unrestrict(2.2);
    expect(s.restriction).toBeNull();
    for (const f of frames((song) => targetMidi(song), { from: 2.2, to: 4.5, t0: 10 + looped.length * HOP })) s.push(f);
    s.flush();
    s.finalizeUntil(4.5);
    expect(statuses(s)).toEqual(['hit', 'hit', 'hit', 'hit']);
  });
});

describe('SingScorer onset timing', () => {
  const NOTE: SingTarget[] = [
    { start: 1, end: 2, midi: 60, lyric: null, scored: true },
    { start: 2, end: 3, midi: 64, lyric: null, scored: true },
  ];

  it('reports an early entry as negative timing', () => {
    // C4 from 0.88 s on (the note starts at 1.0), E4 from 1.9 s (it starts at 2.0).
    const s = run(
      frames((song) => (song >= 1.9 && song < 3 ? 64 : song >= 0.88 && song < 1.9 ? 60 : null), { to: 3.5 }),
      50,
      NOTE,
    );
    expect(statuses(s)).toEqual(['hit', 'hit']);
    expect(s.notes[0].onsetMs).toBeGreaterThan(-140);
    expect(s.notes[0].onsetMs).toBeLessThan(-90);
    expect(s.notes[1].onsetMs).toBeGreaterThan(-130);
    expect(s.notes[1].onsetMs).toBeLessThan(-70);
  });

  it('does not count a brief early touch that does not hold into the note', () => {
    // On C4's pitch at 0.88–0.94, silent until 1.1, then sung: the entry is the late one.
    const s = run(frames((song) => ((song >= 0.88 && song < 0.94) || (song >= 1.1 && song < 2) ? 60 : null), { to: 2.5 }), 50, [NOTE[0]]);
    expect(s.notes[0].status).toBe('hit');
    expect(s.notes[0].onsetMs).toBeGreaterThan(80);
  });

  it('does not take a held note for an early entry of the same pitch', () => {
    const repeated: SingTarget[] = [
      { start: 1, end: 2, midi: 60, lyric: null, scored: true },
      { start: 2, end: 3, midi: 72, lyric: null, scored: true },
    ];
    // C held right through: the second C (an octave up, same pitch class) starts on time, not early.
    const s = run(frames((song) => (song >= 1 && song < 3 ? 60 : null), { to: 3.5 }), 50, repeated);
    expect(statuses(s)).toEqual(['hit', 'hit']);
    expect(s.notes[1].onsetMs).toBeGreaterThanOrEqual(-10);
    expect(s.notes[1].onsetMs).toBeLessThan(40);
  });

  it('counts an entry at most the early window (150 ms) ahead', () => {
    // On the note's pitch from 0.5 s: only the last 150 ms before its start (1.0 s) count.
    const s = run(frames((song) => (song >= 0.5 && song < 2 ? 60 : null), { to: 2.5 }), 50, [NOTE[0]]);
    expect(s.notes[0].onsetMs).toBeGreaterThanOrEqual(-160);
    expect(s.notes[0].onsetMs).toBeLessThanOrEqual(-140);
  });
});

describe('SingScorer per-note deviation', () => {
  it('reports the average deviation of each note, also a tritone off with vibrato', () => {
    const notes: SingTarget[] = [
      { start: 1, end: 2, midi: 69, lyric: null, scored: true },
      { start: 2, end: 3, midi: 75, lyric: null, scored: true },
      { start: 3, end: 4, midi: 76, lyric: null, scored: true },
    ];
    // A4 with a ±40-cent, 5.5 Hz vibrato all along: on A4, a tritone off D#5, a fourth off E5.
    const s = run(frames((song, t) => (song >= 1 && song < 4 ? 69 + 0.4 * Math.sin(2 * Math.PI * 5.5 * t) : null), { to: 4.5 }), 50, notes);
    expect(statuses(s)).toEqual(['hit', 'miss', 'miss']);
    expect(Math.abs(meanDeviationCents(s.notes[0]) as number)).toBeLessThan(10);
    // Folded deviations jump between +600 and −600 here; the mean must stay at the tritone, not ≈ 0.
    expect(Math.abs(meanDeviationCents(s.notes[1]) as number)).toBeGreaterThan(560);
    expect(meanDeviationCents(s.notes[2]) as number).toBeGreaterThan(470);
    expect(meanDeviationCents(s.notes[2]) as number).toBeLessThan(530);
    expect(meanDeviationCents({ ...s.notes[0], centsWeight: 0 })).toBeNull();
  });
});
