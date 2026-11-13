/**
 * StretchGroup against a stand-in of the signalsmith-stretch node whose
 * schedule() applies the library's own time-map rules (testing/fakeAudio.ts):
 * the group's mirror of the processor's time map must agree with what the
 * processor will actually play, and disposal must release the processor.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  FakeAudioContext,
  FakeGain,
  processorInputAt,
  type FakeStretchNode,
  type createFakeStretchFactory,
} from './testing/fakeAudio';

const stretch = vi.hoisted(() => ({ fake: null as ReturnType<typeof createFakeStretchFactory> | null }));
vi.mock('signalsmith-stretch', async () => {
  const m = await import('./testing/fakeAudio');
  stretch.fake = m.createFakeStretchFactory();
  return { default: stretch.fake.factory };
});

import { StretchGroup, loadStretchFactory } from './stretch';

async function makeGroup(tracks = 2, seconds = 30) {
  await loadStretchFactory(); // runs the mock factory above
  const ctx = new FakeAudioContext();
  const dest = new FakeGain(ctx);
  const buffers = Array.from({ length: tracks }, () => ctx.createBuffer(2, seconds * ctx.sampleRate, ctx.sampleRate));
  const g = new StretchGroup(
    ctx as unknown as AudioContext,
    'stems',
    buffers.map((b, i) => ({ name: `t${i}`, buffer: b as unknown as AudioBuffer, destination: dest as unknown as AudioNode })),
  );
  return { ctx, g };
}

/** Compare the group's mirror with the processor's real map over [from, from + span]. */
function expectMirrorMatches(g: StretchGroup, node: FakeStretchNode, from: number, span = 2) {
  for (let t = from; t <= from + span; t += 0.0137) {
    const real = processorInputAt(node.map, t);
    expect(g.isOnAt(t), `active at ${t.toFixed(4)}`).toBe(real !== null);
    if (real !== null) expect(g.inputAt(t)).toBeCloseTo(real, 9);
  }
}

describe('StretchGroup', () => {
  it('uploads one buffer per channel and wires every track', async () => {
    const { g } = await makeGroup(3, 4);
    await g.prepare();
    const node = stretch.fake!.nodes.at(-1)!;
    expect(g.ready).toBe(true);
    expect(g.channels).toBe(6);
    expect(node.buffers).toHaveLength(1); // one addBuffers call: the library cannot read across several
    expect(node.buffers[0]).toHaveLength(6);
    expect(g.latency).toBe(0.15);
  });

  it("keeps its mirror of the time map identical to the processor's", async () => {
    const { ctx, g } = await makeGroup();
    await g.prepare();
    const node = stretch.fake!.nodes.at(-1)!;
    const p = (input: number, rate = 0.75, semitones = 0) => ({ input, rate, semitones, loop: null });

    // Start ahead of the latency, as the engine does.
    ctx.currentTime = 1;
    g.startAt(1.21, p(5));
    expectMirrorMatches(g, node, ctx.currentTime);

    // A speed change while running: one pending entry replaces the plan from 1.6 on.
    ctx.currentTime = 1.4;
    g.cut(1.61);
    g.startAt(1.61, p(g.inputAt(1.61), 1.25));
    expectMirrorMatches(g, node, ctx.currentTime);

    // A seek: fade out now, start elsewhere after the latency (the stop entry is replaced).
    ctx.currentTime = 2.0;
    g.cut(2.005);
    g.stopAt(2.005, true);
    g.startAt(2.21, p(20, 1.25, 3));
    expectMirrorMatches(g, node, ctx.currentTime);

    // A second seek before the first one started: the pending start is dropped.
    ctx.currentTime = 2.1;
    g.cut(2.105);
    g.stopAt(2.105, true);
    g.startAt(2.31, p(30, 1.25, 3));
    expectMirrorMatches(g, node, ctx.currentTime);

    // Pause: stop with a fade, nothing pending afterwards.
    ctx.currentTime = 3;
    g.cut(3.005);
    g.stopAt(3.005, true);
    expectMirrorMatches(g, node, ctx.currentTime);
    expect(g.activeFrom(3.1)).toBe(false);
  });

  it('sends loops only for entries that play into them', async () => {
    const { ctx, g } = await makeGroup();
    await g.prepare();
    const node = stretch.fake!.nodes.at(-1)!;
    ctx.currentTime = 0.5;
    g.startAt(0.71, { input: 10, rate: 1, semitones: 0, loop: { start: 10, end: 11.5 } });
    expect(node.scheduled.at(-1)).toMatchObject({ output: 0.71, input: 10, loopStart: 10, loopEnd: 11.5, active: true });
    expect(g.inputAt(0.71 + 1.6)).toBeCloseTo(10.1, 9);
    expectMirrorMatches(g, node, ctx.currentTime, 4);
    g.stopAt(1, false);
    expect(node.scheduled.at(-1)).toMatchObject({ active: false, loopStart: 0, loopEnd: 0 });
  });

  it('releases a processor node that arrives after the group was disposed', async () => {
    const { g } = await makeGroup();
    const release = stretch.fake!.hold();
    const before = stretch.fake!.nodes.length;
    const prep = g.prepare();
    await Promise.resolve();
    g.dispose();
    release();
    await expect(prep).rejects.toThrow('cancelled');
    const node = stretch.fake!.nodes.at(-1)!;
    expect(stretch.fake!.nodes.length).toBe(before + 1);
    expect(node.disconnected).toBeGreaterThan(0);
    expect(node.dropped).toBe(1);
    expect(node.buffers).toHaveLength(0);
    expect(node.scheduled.at(-1)).toMatchObject({ active: false });
    expect(g.ready).toBe(false);
  });

  it('drops the worklet copy of the audio on dispose', async () => {
    const { g } = await makeGroup();
    await g.prepare();
    const node = stretch.fake!.nodes.at(-1)!;
    g.dispose();
    expect(node.dropped).toBe(1);
    expect(node.buffers).toHaveLength(0);
  });
});
