/**
 * Engine scheduling logic on a fake, deterministic Web Audio context
 * (testing/fakeAudio.ts): time only moves when a test advances it, and the
 * scheduler tick runs through the engine's own ticker (fake setInterval), so
 * transport rules, loops, scheduling bookkeeping and the stretch fallback can
 * be checked exactly. Sound itself is verified in Chrome (e2e/audio-*.spec.ts).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FakeAudioContext,
  FakeBufferSource,
  FakeOscillator,
  type FakeParam,
  fakeAudioBytes,
  type createFakeStretchFactory,
} from './testing/fakeAudio';

const stretch = vi.hoisted(() => ({ fake: null as ReturnType<typeof createFakeStretchFactory> | null }));
vi.mock('signalsmith-stretch', async () => {
  const m = await import('./testing/fakeAudio');
  stretch.fake = m.createFakeStretchFactory();
  return { default: stretch.fake.factory };
});

import { WebAudioEngine } from './engine';
import { loadStretchFactory } from './stretch';

beforeAll(async () => {
  await loadStretchFactory(); // instantiates the mocked module (the engine loads it lazily)
});

const LATENCY = 0.02; // FakeAudioContext.outputLatency: audible time = currentTime - 0.02

/** Song durations served by the fake backend, by URL suffix. */
let durations: Record<string, number> = {};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  vi.stubGlobal('AudioContext', FakeAudioContext);
  durations = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const name = url.split('/').pop()!;
      return { ok: true, status: 200, statusText: '', arrayBuffer: async () => fakeAudioBytes(durations[name] ?? durations.mix ?? 20) };
    }),
  );
  try {
    localStorage.clear();
  } catch {
    /* no storage */
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Internals = {
  timeline: { segments: readonly unknown[] };
  stretchGroups: Array<{ retired: boolean; key: string; ready: boolean }>;
  guideVoices: unknown[];
};

async function setup(opts: { duration?: number; stems?: string[] } = {}) {
  durations.mix = opts.duration ?? 20;
  const e = new WebAudioEngine();
  await e.load('song', { stems: opts.stems ?? [], duration: durations.mix });
  await vi.waitFor(() => expect(e.getState().pendingStems).toEqual([]));
  const ctx = FakeAudioContext.instances.at(-1)!;
  /** Advance the context clock in 25 ms steps, letting the engine's own ticker run. */
  const run = (seconds: number) => {
    for (let t = 0; t < seconds - 1e-9; t += 0.025) {
      ctx.currentTime += 0.025;
      vi.advanceTimersByTime(25);
    }
  };
  return { e, ctx, run, internals: e as unknown as Internals };
}

describe('loops', () => {
  it('playing from before an enabled loop rolls into it (pre-roll), then wraps', async () => {
    const { e, ctx, run } = await setup();
    e.setLoop({ start: 10, end: 12 });
    e.setLoopEnabled(true);
    e.seek(8);
    await e.play();
    expect(e.debug.planAt(Infinity)).toMatchObject({ song: 8, playing: true, loop: { start: 10, end: 12 } });
    run(1);
    expect(e.getTime()).toBeCloseTo(8 + 1 - 0.04 - LATENCY, 3); // after the 40 ms lead
    run(3.5);
    expect(e.getTime()).toBeCloseTo(10 + (8 + 4.5 - 0.04 - LATENCY - 12), 3);
    // The audio wraps with it: a voice starts at the loop start where the first pass ends.
    const wrapAt = 0.04 + 4; // 4 s from 8 to 12
    const v = ctx.nodesOf(FakeBufferSource).find((s) => Math.abs((s.startedAt ?? -1) - wrapAt) < 1e-6);
    expect(v?.offset).toBeCloseTo(10, 9);
  });

  it('playing from past an enabled loop starts at the loop start', async () => {
    const { e } = await setup();
    e.setLoop({ start: 10, end: 12 });
    e.setLoopEnabled(true);
    e.seek(15);
    await e.play();
    expect(e.debug.planAt(Infinity)).toMatchObject({ song: 10, playing: true });
  });

  it('looping without a range loops the whole song instead of stopping at the end', async () => {
    const { e, run } = await setup({ duration: 5 });
    e.setLoopEnabled(true);
    expect(e.getState().loop).toBeNull();
    e.seek(4.5);
    await e.play();
    expect(e.debug.planAt(Infinity)?.loop).toEqual({ start: 0, end: 5 });
    run(1);
    expect(e.getState().playing).toBe(true);
    expect(e.getTime()).toBeCloseTo(4.5 + 1 - 0.04 - LATENCY - 5, 3);
    // Clearing the range while looping keeps looping the whole song; turning looping off ends it.
    e.setLoop({ start: 1, end: 2 });
    e.setLoop(null);
    run(0.2);
    expect(e.debug.planAt(Infinity)?.loop).toEqual({ start: 0, end: 5 });
    e.setLoopEnabled(false);
    run(0.2);
    expect(e.debug.planAt(Infinity)?.loop).toBeNull();
    run(6);
    expect(e.getState().playing).toBe(false);
    expect(e.getTime()).toBe(5);
  });
});

describe('transport bookkeeping', () => {
  it('scrubbing the playhead while stopped does not pile up timeline segments', async () => {
    const { e, ctx, internals } = await setup();
    for (let i = 0; i < 300; i++) {
      ctx.currentTime += 0.005;
      e.seek(i * 0.05);
    }
    expect(internals.timeline.segments.length).toBe(1);
    expect(e.getTime()).toBeCloseTo(299 * 0.05, 9);
    // Playback still starts from the playhead.
    await e.play();
    expect(e.debug.planAt(Infinity)).toMatchObject({ song: 299 * 0.05, playing: true });
  });

  it('stop returns to where playback started; the end of the song stops', async () => {
    const { e, run } = await setup({ duration: 6 });
    e.seek(2);
    await e.play();
    run(1);
    e.seek(4);
    run(0.5);
    e.stop();
    expect(e.getState().playing).toBe(false);
    expect(e.getTime()).toBe(2);
    e.seek(5.5);
    await e.play();
    run(1);
    expect(e.getState().playing).toBe(false);
    expect(e.getTime()).toBe(6);
  });

  it('a seek made while the song is still loading is kept when loading finishes', async () => {
    durations.mix = 20;
    const e = new WebAudioEngine();
    const loading = e.load('song', { stems: [] });
    expect(e.getState()).toMatchObject({ loading: true, loaded: false });
    e.seek(7.5);
    expect(e.getTime()).toBe(7.5);
    await loading;
    expect(e.getState().loaded).toBe(true);
    expect(e.getTime()).toBe(7.5);
    await e.play();
    expect(e.debug.planAt(Infinity)).toMatchObject({ song: 7.5, playing: true });
    // A seek past the end of the decoded audio ends up at its end.
    const again = new WebAudioEngine();
    const loadingAgain = again.load('song', { stems: [] });
    again.seek(60);
    await loadingAgain;
    expect(again.getTime()).toBe(20);
  });

  it('pause() holds at the rendered position, which getRenderedTime() reports ahead of time', async () => {
    const { e, run } = await setup();
    e.seek(3);
    await e.play();
    // During the lead-in nothing has been rendered yet: both read the start position.
    expect(e.getRenderedTime()).toBe(3);
    run(1);
    const heard = e.getTime();
    const rendered = e.getRenderedTime();
    // Ahead of the heard position by the output latency plus the 5 ms cut lead.
    expect(rendered - heard).toBeCloseTo(LATENCY + 0.005, 6);
    e.pause();
    expect(e.getTime()).toBeCloseTo(rendered, 9);
    expect(e.getRenderedTime()).toBeCloseTo(rendered, 9);
  });
});

describe('mixer', () => {
  it('a stem arriving mid-playback does not snap the other strips (no clicks)', async () => {
    const { e, run } = await setup({ stems: ['vocals'] });
    e.setSource('stems');
    await e.play();
    run(0.3);
    type Gate = { gate: { gain: FakeParam }; input: { gain: FakeParam } };
    const tracks = (e as unknown as { tracks: Map<string, Gate> }).tracks;
    const vocals = tracks.get('vocals')!;
    e.setStem('vocals', { muted: true, gain: 0.5 }); // glides from here
    const seen = { gate: vocals.gate.gain.events.length, fader: vocals.input.gain.events.length };
    await e.addStems(['drums']);
    await vi.waitFor(() => expect(e.getState().availableStems).toEqual(['vocals', 'drums']));
    const later = [...vocals.gate.gain.events.slice(seen.gate), ...vocals.input.gain.events.slice(seen.fader)];
    expect(later.length).toBeGreaterThan(0);
    expect(later.every((ev) => ev.type === 'target')).toBe(true); // no cancel / jump
    // The new strip is set up at once (it is not sounding yet).
    const drums = tracks.get('drums')!;
    expect(drums.gate.gain.events.some((ev) => ev.type === 'cancel')).toBe(true);
    expect(drums.gate.gain.value).toBe(1);
  });
});

describe('metronome and guide tone', () => {
  it('toggling the metronome does not re-attack a guide note that is sounding', async () => {
    const { e, ctx, run, internals } = await setup();
    e.setBeatGrid(
      Array.from({ length: 40 }, (_, i) => i * 0.5),
      Array.from({ length: 10 }, (_, i) => i * 2),
    );
    e.setGuideNotes([{ start_s: 1, end_s: 3, midi: 60 }]);
    e.setGuide({ enabled: true });
    e.seek(1.5);
    await e.play();
    run(0.5); // inside the note
    const oscillators = () => ctx.nodesOf(FakeOscillator).length;
    const before = oscillators();
    expect(before).toBe(2); // one voice (sine + triangle)
    const voice = ctx.nodesOf(FakeOscillator)[0];
    const stopBefore = voice.stoppedAt;
    e.setMetronome({ enabled: true });
    run(0.1);
    e.setMetronome({ enabled: false });
    expect(oscillators()).toBe(before);
    expect(voice.stoppedAt).toBe(stopBefore);
    // Changing the guide itself does re-plan the note (released, then re-triggered).
    e.setGuide({ enabled: false });
    e.setGuide({ enabled: true });
    expect(oscillators()).toBe(before + 2);
    expect(internals.guideVoices.length).toBeGreaterThan(0);
  });

  it('a speed or transpose change keeps a sounding guide note: its end moves, its pitch steps, no re-attack', async () => {
    const { e, ctx, run } = await setup();
    e.setGuideNotes([
      { start_s: 1, end_s: 4, midi: 60 },
      { start_s: 4, end_s: 5, midi: 62 },
    ]);
    e.setGuide({ enabled: true });
    e.seek(1.5);
    await e.play();
    run(0.5); // inside the first note
    const oscillators = () => ctx.nodesOf(FakeOscillator);
    expect(oscillators()).toHaveLength(2); // one voice (sine + triangle)
    const [sine] = oscillators();
    const endAt = (rate: number) => {
      // Context time at which the plan reaches song 4 s (the end of the note).
      const seg = e.debug.planAt(Infinity)!;
      return seg.ctx + (4 - seg.song) / rate;
    };
    expect(sine.stoppedAt).toBeCloseTo(endAt(1) + 0.08, 9); // release 70 ms + 10 ms

    e.setSpeed(0.8);
    await vi.waitFor(() => expect(e.debug.planAt(Infinity)).toMatchObject({ mode: 'stretch', rate: 0.8 }));
    expect(oscillators()).toHaveLength(2); // the same voice carries on…
    expect(sine.stoppedAt).toBeCloseTo(endAt(0.8) + 0.08, 9); // …and ends where the slower note ends

    run(0.2);
    e.setTranspose(3);
    await vi.waitFor(() => expect(e.debug.planAt(Infinity)).toMatchObject({ semitones: 3 }));
    expect(oscillators()).toHaveLength(2);
    const step = sine.frequency.events.at(-1)!;
    expect(step).toMatchObject({ type: 'set', time: e.debug.planAt(Infinity)!.ctx });
    expect(step.value).toBeCloseTo(440 * Math.pow(2, (63 - 69) / 12), 6);
    expect(sine.stoppedAt).toBeCloseTo(endAt(0.8) + 0.08, 9);

    // A seek is a jump: the note is released and attacked again.
    e.seek(2);
    run(0.3);
    expect(oscillators().length).toBeGreaterThan(2);
  });
});

describe('time-stretch', () => {
  it('a stretcher failure falls back to varispeed for that song only', async () => {
    stretch.fake!.failNext(1);
    const { e } = await setup();
    e.setSpeed(0.8);
    await e.play();
    expect(e.getState().error).toMatch(/Time-stretch is unavailable/);
    expect(e.debug.planAt(Infinity)).toMatchObject({ mode: 'varispeed', rate: 0.8 });
    e.pause();
    durations.mix = 12;
    await e.load('another', { stems: [], duration: 12 });
    expect(e.getState().error).toBeNull();
    e.setSpeed(0.8);
    await e.play();
    expect(e.debug.planAt(Infinity)).toMatchObject({ mode: 'stretch', rate: 0.8 });
    expect(e.getState().error).toBeNull();
  });

  it('a stretcher replaced while playing is disposed even when playback is paused meanwhile', async () => {
    const { e, run, internals } = await setup({ stems: ['vocals', 'drums'] });
    e.setSource('stems');
    e.setSpeed(0.8);
    await e.play();
    run(0.5);
    expect(internals.stretchGroups.map((g) => g.key)).toEqual(['stems:vocals,drums']);
    // A stem arrives: a new 3-stem stretcher is prepared (held here), the old one is retired.
    const release = stretch.fake!.hold();
    await e.addStems(['bass']);
    await vi.waitFor(() => expect(internals.stretchGroups.some((g) => g.retired)).toBe(true));
    e.pause();
    run(0.2);
    release();
    await vi.waitFor(() => expect(internals.stretchGroups.every((g) => g.ready)).toBe(true));
    run(0.3);
    expect(internals.stretchGroups.map((g) => g.key)).toEqual(['stems:vocals,drums,bass']);
    expect(stretch.fake!.nodes.at(-2)!.dropped).toBe(1); // the old copy of the audio is released
  });
});
