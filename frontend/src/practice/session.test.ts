/**
 * The practice session controller, driven against the audio module's
 * in-memory fake engine and a fake Web MIDI keyboard, on a controlled clock:
 * wait mode, count-in handling, the MIDI dispatch grace before misses, and
 * looped takes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeEngine } from '../audio/testing/fakeEngine';

const { fake, kbd } = vi.hoisted(() => {
  // A fake MIDI keyboard, in place before the session's MidiInput is constructed.
  const input = {
    id: 'test-keys',
    name: 'Test Keys',
    manufacturer: 'Overtone',
    state: 'connected',
    type: 'input',
    onmidimessage: null as null | ((e: { data: Uint8Array; timeStamp: number }) => void),
  };
  const access = { inputs: new Map([[input.id, input]]), outputs: new Map(), sysexEnabled: false, onstatechange: null };
  Object.defineProperty(navigator, 'requestMIDIAccess', { value: () => Promise.resolve(access), configurable: true });
  return { fake: { engine: null as FakeEngine | null }, kbd: input };
});

vi.mock('../audio/engine', async () => {
  const m = await import('../audio/testing/fakeEngine');
  fake.engine = m.createFakeEngine();
  return { engine: fake.engine, createEngine: m.createFakeEngine };
});
// Frames are stepped by the test, not by requestAnimationFrame.
vi.mock('../audio/hooks', () => ({ subscribeFrame: () => () => undefined, useEngineState: () => undefined }));

import { fixtureScore, fixtureSong } from './dev/fixtures';
import { MIDI_SETTLE_SEC, practice } from './session';
import { useInterpretation } from '../state/interpretation';
import { useLibrary } from '../state/library';
import { usePractice } from '../state/practice';

const SONG_ID = 'session-test';
// 120 BPM: one beat = 0.5 s. Right-hand melody on beats 4..7, left-hand notes under beats 4 and 6.
const score = fixtureScore({
  id: SONG_ID,
  bpm: 120,
  bars: 4,
  chords: ['C', 'C', 'F', 'G'],
  melody: [
    { beat: 4, beats: 1, midi: 72 },
    { beat: 5, beats: 1, midi: 74 },
    { beat: 6, beats: 1, midi: 76 },
    { beat: 7, beats: 1, midi: 77 },
    { beat: 10, beats: 1, midi: 79 },
    { beat: 13, beats: 1, midi: 72 },
  ],
  pianoLeft: [
    { beat: 4, beats: 2, midi: 48 },
    { beat: 6, beats: 2, midi: 53 },
  ],
  sections: [
    { label: 'A', startBar: 0, endBar: 2 },
    { label: 'B', startBar: 2, endBar: 4 },
  ],
});
const song = fixtureSong(SONG_ID, score.duration_s, ['vocals', 'piano', 'other'], 'Session Test');

let now = 1000;
const eng = () => fake.engine as FakeEngine;

/** Advance the controlled clock by `ms`, stepping the session's frame loop every ~16 ms. */
function advance(ms: number, step = 16): void {
  let left = ms;
  while (left > 0) {
    const dt = Math.min(step, left);
    now += dt;
    left -= dt;
    if (eng().isPlaying()) eng().time += (dt / 1000) * eng().getState().speed;
    (practice as unknown as { onFrame(): void }).onFrame();
  }
}

/** Advance until the engine reports `song` (or later); throws if the song stops moving. */
function advanceTo(song: number): void {
  for (let guard = 0; eng().getTime() < song - 1e-9; guard++) {
    if (guard > 5000 || !eng().isPlaying()) throw new Error(`stuck at ${eng().getTime()} (playing: ${eng().isPlaying()})`);
    advance(Math.min(16, Math.max(1, ((song - eng().getTime()) / eng().getState().speed) * 1000)));
  }
}

/** Advance until `cond()` holds (at most `maxMs`). */
function advanceUntil(cond: () => boolean, maxMs = 10_000): void {
  for (let waited = 0; !cond(); waited += 16) {
    if (waited > maxMs) throw new Error('condition not reached');
    advance(16);
  }
}

function press(midi: number, at = now): void {
  kbd.onmidimessage?.({ data: new Uint8Array([0x90, midi, 90]), timeStamp: at });
}

function scored() {
  return practice.pianoTargets.map((t, i) => ({ ...t, i })).filter((t) => t.scored);
}

beforeAll(async () => {
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  await eng().load(SONG_ID, { stems: song.stems, duration: score.duration_s });
  useLibrary.setState({ songs: { [SONG_ID]: song }, order: [SONG_ID], scores: { [SONG_ID]: score }, selectedId: SONG_ID });
  practice.init();
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  localStorage.clear();
  usePractice.getState().setSettings({ hand: 'both', waitMode: false, midiTrimMs: 0, midiInputId: 'all' });
  useInterpretation.getState().set({ instrument: 'piano', level: 'full', transpose: 0 });
  eng().setState({ availableStems: [...song.stems], pendingStems: [] });
  eng().setMetronome({ countInBars: 0 });
  eng().setLoop(null);
  eng().setLoopEnabled(false);
  eng().seek(0);
});

afterEach(() => {
  practice.stop('user');
  eng().pause();
});

describe('practice session: piano', () => {
  it('builds piano targets from the arrangement and starts a take', async () => {
    expect(practice.mode).toBe('piano');
    expect(scored().length).toBeGreaterThanOrEqual(6);
    await practice.start();
    expect(practice.isRunning).toBe(true);
    expect(eng().isPlaying()).toBe(true);
    // The player's own stem is lowered for the take and restored afterwards.
    expect(eng().getState().stems.piano.gain).toBeCloseTo(0.3, 5);
    practice.stop('user');
    expect(eng().getState().stems.piano.gain).toBe(1);
    expect(eng().getState().source).toBe('mix');
  });

  it('lowers the player\'s stem when it finishes decoding during the take', async () => {
    // Song just loaded: the mix plays, the piano stem is still being decoded.
    const st = eng().getState();
    eng().setState({ availableStems: st.availableStems.filter((s) => s !== 'piano'), pendingStems: ['piano'] });
    expect(usePractice.getState().notice).toMatch(/piano stem is still loading/);
    await practice.start();
    expect(eng().getState().source).toBe('mix');
    // The stem arrives mid-take: it is lowered at once (the take does not wait for a restart).
    eng().setState({ availableStems: [...eng().getState().availableStems, 'piano'], pendingStems: [] });
    expect(eng().getState().source).toBe('stems');
    expect(eng().getState().stems.piano.gain).toBeCloseTo(0.3, 5);
    expect(usePractice.getState().notice).toBeNull();
    practice.stop('user');
    expect(eng().getState().stems.piano.gain).toBe(1);
    expect(eng().getState().source).toBe('mix');
  });

  it('still counts a press inside the window that reaches the page after the window closed', async () => {
    await practice.start();
    const t = scored()[0];
    // The key went down 60 ms late (inside the ±70 ms good window)…
    advanceTo(t.start + 0.06);
    const pressedAt = now;
    // …but its event is dispatched only after a frame past the window end.
    advance(20);
    expect(eng().getTime()).toBeGreaterThan(t.start + 0.07);
    expect(practice.pianoMatcher!.notes[t.i].status).toBe('pending');
    press(t.midi, pressedAt);
    expect(practice.pianoMatcher!.notes[t.i].status).toBe('good');
    expect(practice.pianoMatcher!.summary()).toMatchObject({ wrong: 0, extra: 0, miss: 0 });
    // A note nobody plays is still missed once the grace has passed.
    const next = scored().find((x) => x.start > t.start + 0.2)!;
    advanceTo(next.start + 0.07 + MIDI_SETTLE_SEC + 0.02);
    expect(practice.pianoMatcher!.notes[next.i].status).toBe('miss');
  });

  it('wait mode holds at each chord, ignores repeated and other-hand keys, and counts other keys as wrong', async () => {
    usePractice.getState().setSettings({ waitMode: true, hand: 'right' });
    await practice.start();
    const first = scored()[0];
    advanceUntil(() => usePractice.getState().phase === 'waiting');
    expect(Math.abs(eng().getTime() - first.start)).toBeLessThan(0.03);
    expect(eng().isPlaying()).toBe(false);
    const group = practice.waitingGroup!;
    const chord = group.map((i) => practice.pianoTargets[i].midi);
    // The left hand (not practiced) plays its C under the chord: neither a target nor an error.
    const leftHand = practice.pianoTargets.find((t) => !t.scored && Math.abs(t.start - first.start) < 0.05)!;
    press(leftHand.midi);
    press(chord[0]);
    // Striking the accepted key again is fine too.
    press(chord[0]);
    press(61);
    expect(practice.pianoMatcher!.summary().wrong).toBe(1);
    for (const m of chord.slice(1)) press(m);
    expect(usePractice.getState().phase).toBe('running');
    expect(eng().isPlaying()).toBe(true);
    expect(group.every((i) => practice.pianoMatcher!.notes[i].status === 'good')).toBe(true);
  });

  it('wait mode pauses one output latency before the chord is heard, so the sound stops at the chord', async () => {
    const e = eng();
    const getOutputLatency = e.getOutputLatency;
    e.getOutputLatency = () => 0.15;
    try {
      usePractice.getState().setSettings({ waitMode: true, hand: 'right' });
      await practice.start();
      const first = scored()[0];
      advanceUntil(() => usePractice.getState().phase === 'waiting');
      expect(eng().isPlaying()).toBe(false);
      // pause() holds at the rendered position (heard + 150 ms + the 5 ms cut lead): it was
      // called ~150 ms of song before the chord is heard (10 ms margin, one 16 ms frame).
      const ahead = first.start - eng().getTime();
      expect(ahead).toBeGreaterThan(0.165 - 0.017);
      expect(ahead).toBeLessThanOrEqual(0.165 + 1e-9);
      expect(practice.pianoTargets[practice.waitingGroup![0]].start).toBe(first.start);
    } finally {
      e.getOutputLatency = getOutputLatency;
    }
  });

  it('lets the player skip a chord in wait mode by pressing play', async () => {
    usePractice.getState().setSettings({ waitMode: true });
    await practice.start();
    advanceUntil(() => usePractice.getState().phase === 'waiting');
    const group = practice.waitingGroup!;
    const chordStart = practice.pianoTargets[group[0]].start;
    // The player gives up on this chord and presses play (Space).
    void eng().play();
    advance(16);
    expect(usePractice.getState().phase).toBe('running');
    // The song moves on past the chord instead of stopping on it again…
    advance(300);
    expect(eng().isPlaying() || usePractice.getState().phase === 'waiting').toBe(true);
    expect(eng().getTime()).toBeGreaterThan(chordStart + 0.1);
    // …and its notes count as missed.
    expect(group.every((i) => practice.pianoMatcher!.notes[i].status === 'miss')).toBe(true);
  });

  it('leaves the waiting state when the arrangement changes during a wait', async () => {
    usePractice.getState().setSettings({ waitMode: true });
    await practice.start();
    advanceUntil(() => usePractice.getState().phase === 'waiting');
    // A different hand rebuilds the targets: scoring restarts, the take is simply paused.
    usePractice.getState().setSettings({ hand: 'left' });
    expect(practice.isRunning).toBe(true);
    expect(practice.waitingGroup).toBeNull();
    expect(usePractice.getState()).toMatchObject({ phase: 'running', waitingFor: null });
  });

  it('suspends the count-in while wait mode is on, also when it is switched on mid-take', async () => {
    eng().setMetronome({ countInBars: 2 });
    await practice.start();
    expect(eng().getState().metronome.countInBars).toBe(2);
    usePractice.getState().setSettings({ waitMode: true });
    expect(eng().getState().metronome.countInBars).toBe(0);
    usePractice.getState().setSettings({ waitMode: false });
    expect(eng().getState().metronome.countInBars).toBe(2);
    usePractice.getState().setSettings({ waitMode: true });
    practice.stop('user');
    expect(eng().getState().metronome.countInBars).toBe(2);
  });

  it('re-opens the notes after a seek back made while paused', async () => {
    await practice.start();
    const [a, b] = scored();
    advanceTo(a.start);
    press(a.midi);
    advanceTo(b.start);
    press(b.midi);
    advance(200);
    expect(practice.pianoMatcher!.notes[a.i].status).toBe('perfect');
    // Pause, go back to the start, play again (the take keeps running).
    eng().pause();
    advance(300);
    eng().seek(0);
    advance(300);
    void eng().play();
    advance(16);
    expect(practice.pianoMatcher!.notes[a.i].status).toBe('pending');
    advanceTo(a.start);
    press(a.midi);
    expect(practice.pianoMatcher!.notes[a.i].status).toBe('perfect');
    expect(practice.pianoMatcher!.summary()).toMatchObject({ wrong: 0, extra: 0 });
  });

  it('skips the notes jumped over by a seek forward made while paused', async () => {
    await practice.start();
    const later = scored().filter((t) => t.start > 2.5);
    eng().pause();
    advance(100);
    eng().seek(later[0].start + 0.5);
    advance(300);
    void eng().play();
    advance(100);
    const passed = scored().filter((t) => t.start < later[0].start + 0.4);
    expect(passed.every((t) => ['skipped', 'miss'].includes(practice.pianoMatcher!.notes[t.i].status))).toBe(true);
    expect(passed.filter((t) => practice.pianoMatcher!.notes[t.i].status === 'skipped').length).toBeGreaterThan(0);
  });

  it('says so when playback is not in the key the sheet (and the scoring) uses', () => {
    useInterpretation.getState().set({ linkAudio: false, transpose: 2 });
    expect(eng().getState().transpose).toBe(0);
    expect(usePractice.getState().notice).toMatch(/another key \(0 st\) than the sheet \(\+2 st\)/);
    // Linked again: playback follows the sheet and the note goes away.
    useInterpretation.getState().set({ linkAudio: true });
    expect(eng().getState().transpose).toBe(2);
    expect(usePractice.getState().notice).toBeNull();
    useInterpretation.getState().set({ transpose: 0 });
    expect(eng().getState().transpose).toBe(0);
  });

  it('limits a section take to its loop and judges the rest again when the loop is switched off', async () => {
    const sections = practice.sections;
    expect(sections.map((s) => s.label)).toEqual(['A', 'B']);
    await practice.practiceSection(0);
    expect(practice.isRunning).toBe(true);
    const inB = scored().filter((t) => t.start >= sections[1].start);
    expect(inB.length).toBeGreaterThan(0);
    expect(inB.every((t) => practice.pianoMatcher!.notes[t.i].status === 'skipped')).toBe(true);
    // "Whole song" in the section picker mid-take: section B is judged again.
    await practice.practiceSection(null);
    expect(eng().getState().loopEnabled).toBe(false);
    expect(inB.every((t) => practice.pianoMatcher!.notes[t.i].status === 'pending')).toBe(true);
  });
});
