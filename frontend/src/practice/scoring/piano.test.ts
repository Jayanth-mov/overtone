import { describe, expect, it } from 'vitest';
import { parseMidiMessage } from '../midi';
import { GOOD_MS, onsetGroups, PERFECT_MS, PianoMatcher, type PianoTarget } from './piano';

/** Deterministic PRNG (mulberry32) and a normal sample via Box–Muller. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  return { next, normal };
}

/** Right-hand melody in 8ths plus left-hand chords on each beat, 120 BPM. */
function song(beats = 16): PianoTarget[] {
  const out: PianoTarget[] = [];
  const mel = [72, 74, 76, 77, 79, 77, 76, 74];
  for (let b = 0; b < beats; b++) {
    const t = 1 + b * 0.5;
    for (const m of b % 2 ? [48, 55, 64] : [43, 50, 59]) out.push({ start: t, end: t + 0.45, midi: m, hand: 'L', scored: true });
    out.push({ start: t, end: t + 0.24, midi: mel[(2 * b) % 8], hand: 'R', scored: true });
    out.push({ start: t + 0.25, end: t + 0.49, midi: mel[(2 * b + 1) % 8], hand: 'R', scored: true });
  }
  return out.sort((a, b) => a.start - b.start || a.midi - b.midi);
}

describe('PianoMatcher', () => {
  it('classifies jittered key presses into perfect and good', () => {
    const targets = song();
    const m = new PianoMatcher(targets);
    const r = rng(7);
    const errs: number[] = [];
    // Play every note with ~25 ms (1 σ) of human jitter, clamped to the good window.
    for (const t of targets) {
      const err = Math.max(-0.065, Math.min(0.065, r.normal() * 0.025));
      errs.push(err * 1000);
      m.noteOn({ midi: t.midi, song: t.start + err, speed: 1 });
    }
    m.advance(100, 1);
    const sum = m.summary();
    const expectPerfect = errs.filter((e) => Math.abs(e) <= PERFECT_MS).length;
    expect(sum.miss).toBe(0);
    expect(sum.wrong + sum.extra).toBe(0);
    expect(sum.perfect).toBe(expectPerfect);
    expect(sum.good).toBe(targets.length - expectPerfect);
    expect(sum.accuracy).toBe(1);
    // Each note carries its own signed error.
    targets.forEach((_, i) => expect(m.notes[i].errorMs).toBeCloseTo(errs[i], 6));
  });

  it('pairs each press with the right note of a fast repeated figure', () => {
    // Same key every 100 ms; presses are late by 30 ms then early by 30 ms alternately.
    const targets: PianoTarget[] = Array.from({ length: 10 }, (_, i) => ({
      start: 1 + i * 0.1,
      end: 1.08 + i * 0.1,
      midi: 60,
      hand: 'R' as const,
      scored: true,
    }));
    const m = new PianoMatcher(targets);
    targets.forEach((t, i) => m.noteOn({ midi: 60, song: t.start + (i % 2 ? -0.03 : 0.03), speed: 1 }));
    m.advance(10, 1);
    expect(m.summary()).toMatchObject({ perfect: 10, miss: 0, extra: 0, wrong: 0 });
    m.notes.forEach((n, i) => expect(n.errorMs).toBeCloseTo(i % 2 ? -30 : 30, 6));
  });

  it('marks presses outside the good window as wrong/extra and the notes as missed', () => {
    const targets: PianoTarget[] = [
      { start: 1, end: 1.4, midi: 60, hand: 'R', scored: true },
      { start: 2, end: 2.4, midi: 62, hand: 'R', scored: true },
    ];
    const m = new PianoMatcher(targets);
    // 90 ms late for the first note: nothing else is due then, so it is "extra".
    expect(m.noteOn({ midi: 60, song: 1.09, speed: 1 }).kind).toBe('extra');
    // Right on time but the wrong key: "wrong".
    expect(m.noteOn({ midi: 63, song: 2.0, speed: 1 }).kind).toBe('wrong');
    m.advance(5, 1);
    expect(m.notes.map((n) => n.status)).toEqual(['miss', 'miss']);
    expect(m.summary()).toMatchObject({ hits: 0, miss: 2, wrong: 1, extra: 1, accuracy: 0 });
  });

  it('counts a second press of an already-played note as extra', () => {
    const m = new PianoMatcher([{ start: 1, end: 1.5, midi: 60, hand: 'R', scored: true }]);
    expect(m.noteOn({ midi: 60, song: 1.0, speed: 1 }).kind).toBe('perfect');
    expect(m.noteOn({ midi: 60, song: 1.03, speed: 1 }).kind).toBe('extra');
  });

  it('treats the hand that is not being practiced as neither target nor error', () => {
    const targets = song(4).map((t) => ({ ...t, scored: t.hand === 'R' }));
    const m = new PianoMatcher(targets);
    for (const t of targets) m.noteOn({ midi: t.midi, song: t.start + 0.01, speed: 1 });
    m.advance(100, 1);
    const sum = m.summary();
    expect(sum.hits).toBe(targets.filter((t) => t.scored).length);
    expect(sum.wrong + sum.extra).toBe(0);
    expect(m.played.filter((p) => p.kind === 'ignored').length).toBe(targets.filter((t) => !t.scored).length);
    expect(m.notes.filter((n) => n.status === 'unscored').length).toBe(targets.filter((t) => !t.scored).length);
  });

  it('converts windows to song time with the playback speed', () => {
    const t: PianoTarget[] = [{ start: 2, end: 3, midi: 64, hand: 'R', scored: true }];
    // At half speed, 30 ms of song time is 60 ms of real time: good, not perfect.
    const half = new PianoMatcher(t);
    const r1 = half.noteOn({ midi: 64, song: 2.03, speed: 0.5 });
    expect(r1.kind).toBe('good');
    expect(r1.errorMs).toBeCloseTo(60, 6);
    // 40 ms of song time is 80 ms real at half speed: outside the good window.
    const half2 = new PianoMatcher(t);
    expect(half2.noteOn({ midi: 64, song: 2.04, speed: 0.5 }).kind).toBe('extra');
    // At 1.5× 57 ms of song time is 38 ms real: perfect.
    const fast = new PianoMatcher(t);
    const r3 = fast.noteOn({ midi: 64, song: 2.057, speed: 1.5 });
    expect(r3.kind).toBe('perfect');
    expect(r3.errorMs).toBeCloseTo(38, 6);
  });

  it('only misses a note after its whole window has passed', () => {
    const m = new PianoMatcher([{ start: 1, end: 1.5, midi: 60, hand: 'R', scored: true }]);
    m.advance(1 + GOOD_MS / 1000 - 0.001, 1);
    expect(m.notes[0].status).toBe('pending');
    m.advance(1 + GOOD_MS / 1000 + 0.001, 1);
    expect(m.notes[0].status).toBe('miss');
  });

  it('re-opens notes after a loop back and drops the old presses', () => {
    const targets = song(4);
    const m = new PianoMatcher(targets);
    for (const t of targets) m.noteOn({ midi: t.midi, song: t.start, speed: 1 });
    m.noteOn({ midi: 30, song: 2.2, speed: 1 });
    m.advance(10, 1);
    expect(m.summary().wrong + m.summary().extra).toBe(1);
    m.jumpBack(1.9, 1);
    const reopened = targets.filter((t) => t.start >= 1.9 - 0.07).length;
    expect(m.notes.filter((n) => n.status === 'pending').length).toBe(reopened);
    expect(m.summary().wrong + m.summary().extra).toBe(0);
  });

  it('skips notes jumped over by a forward seek', () => {
    const targets = song(8);
    const m = new PianoMatcher(targets);
    m.advance(1.2, 1);
    m.jumpForward(1.2, 3.0, 1);
    const skipped = m.notes.filter((n) => n.status === 'skipped').length;
    expect(skipped).toBe(targets.filter((t) => t.start + 0.07 >= 1.2 && t.start < 3.0 - 0.07).length);
    expect(m.summary().miss).toBe(targets.filter((t) => t.start + 0.07 < 1.2).length);
  });

  it('accepts chords in wait mode regardless of timing', () => {
    const targets = song(2);
    const m = new PianoMatcher(targets);
    const groups = onsetGroups(targets);
    expect(groups[0].map((i) => targets[i].midi).sort()).toEqual([43, 50, 59, 72].sort());
    for (const i of groups[0]) m.acceptWaiting(i, targets[i].start + 2);
    expect(groups[0].every((i) => m.notes[i].status === 'good' && m.notes[i].waited)).toBe(true);
    m.rejectWaiting(61, 3, groups[0][0]);
    expect(m.summary().wrong).toBe(1);
  });
});

describe('onsetGroups', () => {
  it('groups notes struck together and skips unscored notes', () => {
    const t: PianoTarget[] = [
      { start: 1, end: 2, midi: 60, hand: 'R', scored: true },
      { start: 1.01, end: 2, midi: 64, hand: 'R', scored: true },
      { start: 1.02, end: 2, midi: 40, hand: 'L', scored: false },
      { start: 1.5, end: 2, midi: 67, hand: 'R', scored: true },
    ];
    expect(onsetGroups(t)).toEqual([[0, 1], [3]]);
  });
});

describe('parseMidiMessage', () => {
  it('decodes note on/off on any channel', () => {
    expect(parseMidiMessage([0x90, 60, 100])).toEqual({ type: 'on', midi: 60, velocity: 100, channel: 0 });
    expect(parseMidiMessage([0x93, 61, 1])).toEqual({ type: 'on', midi: 61, velocity: 1, channel: 3 });
    expect(parseMidiMessage([0x80, 60, 64])).toEqual({ type: 'off', midi: 60, velocity: 64, channel: 0 });
  });
  it('treats note-on with velocity 0 as note-off', () => {
    expect(parseMidiMessage([0x90, 60, 0])).toEqual({ type: 'off', midi: 60, velocity: 0, channel: 0 });
  });
  it('decodes control changes and ignores everything else', () => {
    expect(parseMidiMessage([0xb0, 64, 127])).toEqual({ type: 'cc', controller: 64, value: 127, channel: 0 });
    expect(parseMidiMessage([0xf8])).toBeNull(); // clock
    expect(parseMidiMessage([0xe0, 0, 64])).toBeNull(); // pitch bend
    expect(parseMidiMessage([])).toBeNull();
    expect(parseMidiMessage(null)).toBeNull();
  });
});

describe('PianoMatcher take boundaries', () => {
  it('skips targets that passed before the take began and restricts to a loop', () => {
    const targets = song(8);
    const m = new PianoMatcher(targets);
    m.begin(2.0, 1);
    m.advance(2.5, 1);
    const before = targets.filter((t) => t.start + 0.07 < 2.0).length;
    expect(m.notes.filter((n) => n.status === 'skipped').length).toBe(before);
    expect(m.notes.filter((n) => n.status === 'miss').length).toBe(targets.filter((t) => t.start >= 1.93 && t.start + 0.07 < 2.5).length);
    const looped = new PianoMatcher(targets);
    looped.restrictTo(2, 3);
    expect(looped.notes.filter((n) => n.status === 'pending').length).toBe(targets.filter((t) => t.start >= 2 && t.start < 3).length);
  });
});

describe('PianoMatcher wait mode presses', () => {
  /** C major chord (both hands) at 1 s and a right-hand E at 2 s; the left hand is not practiced. */
  function chordSong(): PianoTarget[] {
    return [
      { start: 1, end: 2, midi: 48, hand: 'L', scored: false },
      { start: 1, end: 2, midi: 60, hand: 'R', scored: true },
      { start: 1, end: 2, midi: 64, hand: 'R', scored: true },
      { start: 2, end: 3, midi: 64, hand: 'R', scored: true },
    ];
  }

  it('accepts the chord keys, ignores repeats and the other hand, and counts other keys as wrong', () => {
    const targets = chordSong();
    const m = new PianoMatcher(targets);
    const group = onsetGroups(targets)[0];
    expect(group).toEqual([1, 2]);
    expect(m.pressWhileWaiting(60, 1, group).kind).toBe('good');
    // Re-striking the key that was just accepted is not an error…
    expect(m.pressWhileWaiting(60, 1, group).kind).toBe('ignored');
    // …nor is the left-hand C the player adds while only the right hand is scored.
    expect(m.pressWhileWaiting(48, 1, group).kind).toBe('ignored');
    // A key that belongs to neither is wrong.
    expect(m.pressWhileWaiting(61, 1, group).kind).toBe('wrong');
    expect(m.pressWhileWaiting(64, 1, group).kind).toBe('good');
    expect(m.notes.map((n) => n.status)).toEqual(['unscored', 'good', 'good', 'pending']);
    expect(m.summary()).toMatchObject({ good: 2, wrong: 1, extra: 0 });
  });
});

describe('PianoMatcher loop restriction', () => {
  it('keeps targets outside the loop skipped when the loop wraps', () => {
    const targets = song(8); // 1.0 … 4.75 s
    const m = new PianoMatcher(targets);
    m.restrictTo(2, 3);
    for (const t of targets) if (t.start >= 2 && t.start < 3) m.noteOn({ midi: t.midi, song: t.start, speed: 1 });
    m.advance(3.0, 1);
    // Loop wraps back to 2.0: the loop's notes re-open, nothing outside it does.
    m.jumpBack(2.0, 1);
    const inside = targets.filter((t) => t.start >= 2 && t.start < 3).length;
    expect(m.notes.filter((n) => n.status === 'pending').length).toBe(inside);
    expect(m.notes.filter((n) => n.status === 'skipped').length).toBe(targets.length - inside);
    expect(m.restriction).toEqual({ start: 2, end: 3 });
  });

  it('judges the rest of the song again when the loop is switched off', () => {
    const targets = song(8);
    const m = new PianoMatcher(targets);
    m.restrictTo(2, 3);
    m.advance(2.9, 1);
    m.unrestrict(2.9);
    expect(m.restriction).toBeNull();
    const later = targets.filter((t) => t.start >= 2.9).length;
    expect(m.notes.filter((n, i) => n.status === 'pending' && targets[i].start >= 2.9).length).toBe(later);
    // Targets before the loop stay skipped; the ones after it are now missed when passed.
    m.advance(10, 1);
    expect(m.summary().miss).toBe(targets.filter((t) => t.start >= 2).length);
    expect(m.notes.filter((n) => n.status === 'skipped').length).toBe(targets.filter((t) => t.start < 2).length);
  });
});
