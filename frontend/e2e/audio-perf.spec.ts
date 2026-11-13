/**
 * CPU cost of playback with 6 stems, measured in real Chrome.
 *
 * 1. Real time: renderer-process CPU time (Chrome DevTools Protocol
 *    SystemInfo.getProcessInfo) over 8 s of playback per scenario, on the audio
 *    harness page (panels and meters animating, as in the app).
 * 2. Offline: how much faster than real time the 12-channel stretch processor
 *    (6 stereo stems) and the 2-channel one (mix) render in an OfflineAudioContext.
 *
 *   OVERTONE_URL=http://127.0.0.1:5182 npx playwright test e2e/audio-perf.spec.ts
 *
 * Results are printed and attached to the test; the assertions only catch
 * gross regressions (this is a 10-core M4; numbers vary with load).
 */
import { expect, test, type Page } from '@playwright/test';
import { STEMS, loadSong, prepareSong, setupPage, type TestSong } from '../src/audio/testing/e2e';

let fixture: TestSong;

test.beforeAll(() => {
  fixture = prepareSong(60, STEMS);
});

test.setTimeout(240_000);

async function rendererCpu(page: Page): Promise<number> {
  const session = await page.context().browser()!.newBrowserCDPSession();
  try {
    const info = (await session.send('SystemInfo.getProcessInfo' as never)) as unknown as {
      processInfo: { type: string; id: number; cpuTime: number }[];
    };
    return info.processInfo.filter((p) => p.type === 'renderer').reduce((s, p) => s + p.cpuTime, 0);
  } finally {
    await session.detach();
  }
}

/** Chrome's AudioContext.playbackStats (underruns at the output), when available. */
function playbackStats(page: Page) {
  return page.evaluate(() => {
    const ctx = (window as any).__overtone.engine.debug.context();
    const s = ctx?.playbackStats?.toJSON?.();
    return s ? { events: s.underrunEvents as number, duration: s.underrunDuration as number, total: s.totalDuration as number } : null;
  });
}

async function measure(
  page: Page,
  label: string,
  seconds: number,
  setup: string | null,
): Promise<{ label: string; cpu: number; underruns: number | null; underrunMs: number | null }> {
  if (setup) {
    await page.evaluate(async (setup) => {
      const t = (window as any).__t;
      const [speed, transpose, source] = setup.split('|');
      await t.playFrom(5, { speed: Number(speed), transpose: Number(transpose), source });
      await t.sleep(500);
    }, setup);
  } else {
    await page.evaluate(() => (window as any).__overtone.engine.pause());
    await page.waitForTimeout(500);
  }
  const s0 = await playbackStats(page);
  const c0 = await rendererCpu(page);
  const w0 = Date.now();
  await page.waitForTimeout(seconds * 1000);
  const c1 = await rendererCpu(page);
  const wall = (Date.now() - w0) / 1000;
  // playbackStats refresh about once a second: let the last interval land.
  await page.waitForTimeout(1100);
  const s1 = await playbackStats(page);
  return {
    label,
    cpu: ((c1 - c0) / wall) * 100,
    underruns: s0 && s1 ? s1.events - s0.events : null,
    underrunMs: s0 && s1 ? (s1.duration - s0.duration) * 1000 : null,
  };
}

test('CPU with 6 stems: real-time renderer load and offline stretch cost', async ({ page }, info) => {
  const errors: string[] = [];
  await setupPage(page, fixture.files, errors);
  await loadSong(page, fixture.song, STEMS);
  // Prepare both stretchers first so their one-off setup is not measured.
  await page.evaluate(async () => {
    const t = (window as any).__t;
    await t.playFrom(1, { speed: 0.75, source: 'stems' });
    await t.playFrom(1, { speed: 0.75, source: 'mix' });
    t.e().pause();
  });

  const rows = [];
  rows.push(await measure(page, 'idle (song loaded, stopped)', 6, null));
  rows.push(await measure(page, 'mix, 1.00× (direct)', 8, '1|0|mix'));
  rows.push(await measure(page, '6 stems, 1.00× (direct)', 8, '1|0|stems'));
  rows.push(await measure(page, 'mix, 0.75× (stretch, 2 ch)', 8, '0.75|0|mix'));
  rows.push(await measure(page, '6 stems, 0.75× (stretch, 12 ch)', 8, '0.75|0|stems'));
  rows.push(await measure(page, '6 stems, 1.25× (stretch, 12 ch)', 8, '1.25|0|stems'));
  rows.push(await measure(page, '6 stems, 1.00× +3 st (stretch + formants)', 8, '1|3|stems'));
  await page.evaluate(() => (window as any).__overtone.engine.pause());

  // Offline real-time factor of the processor itself (same configuration as the engine).
  const offline = await page.evaluate(async () => {
    const { StretchGroup } = await import('/src/audio/stretch.ts' as string);
    const sr = 48000;
    const seconds = 20;
    const out: { label: string; rtf: number; cpu: number; latency: number }[] = [];
    for (const [label, tracks, semitones] of [
      ['offline: mix 2 ch @0.75×', 1, 0],
      ['offline: 6 stems 12 ch @0.75×', 6, 0],
      ['offline: 6 stems 12 ch @1.00× +3 st', 6, 3],
    ] as const) {
      const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: sr * seconds, sampleRate: sr });
      const dest = ctx.createGain();
      dest.connect(ctx.destination);
      const bufs = Array.from({ length: tracks }, (_, k) => {
        const b = ctx.createBuffer(2, sr * (seconds + 5), sr);
        for (let c = 0; c < 2; c++) {
          const d = b.getChannelData(c);
          let x = 1234 + k * 77 + c;
          for (let i = 0; i < d.length; i++) {
            x = (x * 1103515245 + 12345) & 0x7fffffff;
            d[i] = 0.1 * Math.sin((2 * Math.PI * (110 * (k + 1)) * i) / sr) + ((x / 0x7fffffff) - 0.5) * 0.02;
          }
        }
        return b;
      });
      const g = new StretchGroup(ctx as unknown as AudioContext, 'stems', bufs.map((b, i) => ({ name: `t${i}`, buffer: b, destination: dest })));
      await g.prepare();
      g.startAt(0, { input: 0, rate: semitones ? 1 : 0.75, semitones, loop: null });
      // A round trip guarantees the processor has received the schedule before rendering starts.
      await (g as any).node.latency();
      const t0 = performance.now();
      await ctx.startRendering();
      const ms = performance.now() - t0;
      out.push({ label, rtf: (seconds * 1000) / ms, cpu: (ms / (seconds * 1000)) * 100, latency: g.latency });
      g.dispose();
    }
    return out;
  });

  const lines = [
    ...rows.map(
      (r) =>
        `${r.label.padEnd(44)} ${r.cpu.toFixed(1).padStart(6)} % of one core (renderer process)` +
        (r.underruns === null ? '' : `, ${r.underruns} output underruns (${(r.underrunMs ?? 0).toFixed(1)} ms)`),
    ),
    ...offline.map((o) => `${o.label.padEnd(44)} ${o.cpu.toFixed(1).padStart(6)} % of one core (${o.rtf.toFixed(1)}× real time, latency ${(o.latency * 1000).toFixed(0)} ms)`),
  ];
  console.log(lines.join('\n'));
  await info.attach('cpu.txt', { body: lines.join('\n'), contentType: 'text/plain' });

  const byLabel = Object.fromEntries(rows.map((r) => [r.label, r.cpu]));
  expect(byLabel['6 stems, 0.75× (stretch, 12 ch)']).toBeLessThan(60);
  for (const o of offline) expect(o.rtf).toBeGreaterThan(3);
  expect(errors).toEqual([]);
});
