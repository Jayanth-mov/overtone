/**
 * Piano mode end to end in Chrome with a fake Web MIDI keyboard (injected
 * before the app loads). The test reads the targets the arrangement produced,
 * then "plays" them in time through the fake keyboard: two notes are left out,
 * one wrong key and one stray key are added. It also checks wait mode holding
 * the song until the right keys are pressed.
 *
 * Needs the Vite dev server (see practice-sing.spec.ts).
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { mockApi, openPractice } from '../src/practice/dev/e2e';
import { fixtureScore, fixtureSong, silence, wavBytes } from '../src/practice/dev/fixtures';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = resolve(ROOT, '.cache/practice-e2e');
mkdirSync(OUT, { recursive: true });

const SONG_ID = 'e2e-piano';
const score = fixtureScore({
  id: SONG_ID,
  title: 'E2E Piano',
  bpm: 96,
  // Bar 1 is empty: the schedule is computed once playback is audibly running.
  bars: 5,
  chords: ['C', 'C', 'F', 'G', 'C'],
  melody: [
    { beat: 5, beats: 1, midi: 72 },
    { beat: 6, beats: 1, midi: 74 },
    { beat: 7, beats: 1, midi: 76 },
    { beat: 9, beats: 1, midi: 77 },
    { beat: 10, beats: 1, midi: 76 },
    { beat: 11, beats: 1, midi: 74 },
    { beat: 13, beats: 1, midi: 71 },
    { beat: 14, beats: 1, midi: 74 },
    { beat: 15, beats: 1, midi: 79 },
    { beat: 17, beats: 2, midi: 72 },
  ],
  pianoLeft: [
    { beat: 4, beats: 4, midi: 48 },
    { beat: 8, beats: 4, midi: 53 },
    { beat: 12, beats: 4, midi: 55 },
    { beat: 16, beats: 4, midi: 48 },
  ],
});
const song = fixtureSong(SONG_ID, score.duration_s, ['vocals', 'piano', 'other'], 'E2E Piano');
const audio = Buffer.from(wavBytes(silence(score.duration_s, 44100), 44100));

test.use({ viewport: { width: 1440, height: 820 } });

/** A fake MIDIAccess with one keyboard; window.__fakeMidi.send([status, d1, d2]) plays it. */
const FAKE_MIDI = `
(() => {
  const input = { id: 'fake-keys', name: 'Overtone Test Keys', manufacturer: 'Overtone', state: 'connected', type: 'input', onmidimessage: null };
  const access = { inputs: new Map([[input.id, input]]), outputs: new Map(), sysexEnabled: false, onstatechange: null };
  window.__fakeMidi = {
    send(bytes) {
      if (input.onmidimessage) input.onmidimessage({ data: new Uint8Array(bytes), timeStamp: performance.now() });
    },
  };
  Object.defineProperty(navigator, 'requestMIDIAccess', { value: () => Promise.resolve(access), configurable: true });
})();
`;

async function setup(page: Page) {
  await page.addInitScript(FAKE_MIDI);
  await mockApi(page, song, score, audio);
  await openPractice(page, SONG_ID, { instrument: 'piano', level: 'full', transpose: 0 }, { hand: 'both', waitMode: false });
  await expect(page.getByTestId('practice-piano-roll')).toBeVisible();
  await page.waitForFunction(
    () => {
      const o = (window as any).__overtone;
      return o.engine.getState().loaded && (o.practice?.pianoTargets.length ?? 0) >= 8;
    },
    undefined,
    { timeout: 30_000 },
  );
  await expect(page.getByTestId('practice-midi-select')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('practice-midi-select')).toContainText('Overtone Test Keys');
}

test('piano mode scores MIDI key presses against the arrangement', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await setup(page);

  await page.getByTestId('practice-start').click();
  await expect(page.getByTestId('practice-start')).toHaveText(/Stop/);
  // getTime() is the audible position: it holds still for the output latency after play().
  await page.waitForFunction(() => (window as any).__overtone.engine.getTime() > 0.3, undefined, { timeout: 10_000 });

  // Schedule the performance from the engine clock: every scored target on time,
  // except two left out; plus a wrong key next to target 5 and a stray key.
  const plan = await page.evaluate(() => {
    const o = (window as any).__overtone;
    const fake = (window as any).__fakeMidi;
    const targets = o.practice.pianoTargets.map((t: any, i: number) => ({ ...t, i })).filter((t: any) => t.scored);
    const skip = new Set([targets[2].i, targets[7].i]);
    const events: { song: number; bytes: number[] }[] = [];
    for (const t of targets) {
      if (skip.has(t.i)) continue;
      events.push({ song: t.start, bytes: [0x90, t.midi, 90] });
      events.push({ song: t.start + 0.15, bytes: [0x80, t.midi, 0] });
    }
    const wrongAt = targets[5].start;
    events.push({ song: wrongAt, bytes: [0x90, 61, 80] });
    events.push({ song: wrongAt + 0.1, bytes: [0x80, 61, 0] });
    // A stray key halfway between two onsets that are at least 0.5 s apart.
    let stray = 0;
    for (let k = 1; k < targets.length; k++) {
      if (targets[k].start - targets[k - 1].start >= 0.5) {
        stray = (targets[k].start + targets[k - 1].start) / 2;
        break;
      }
    }
    events.push({ song: stray, bytes: [0x90, 86, 80] });
    events.push({ song: stray + 0.1, bytes: [0x80, 86, 0] });
    const speed = o.engine.getState().speed;
    for (const ev of events) {
      const delay = ((ev.song - o.engine.getTime()) / speed) * 1000;
      setTimeout(() => fake.send(ev.bytes), Math.max(0, delay));
    }
    return { scored: targets.length, skipped: skip.size };
  });

  await page.waitForFunction(() => (window as any).__overtone.engine.getTime() > 4, undefined, { timeout: 15_000 });
  await page.screenshot({ path: resolve(OUT, 'piano-running.png') });
  await page.waitForFunction(() => (window as any).__overtone.usePractice.getState().phase === 'idle', undefined, {
    timeout: 30_000,
  });
  const sum = await page.evaluate(() => (window as any).__overtone.practice.pianoMatcher.summary());
  expect(sum.miss).toBe(plan.skipped);
  expect(sum.perfect + sum.good).toBe(plan.scored - plan.skipped);
  // setTimeout jitter is a few ms: nearly everything lands in the ±40 ms window.
  expect(sum.perfect).toBeGreaterThanOrEqual(plan.scored - plan.skipped - 1);
  expect(sum.wrong).toBe(1);
  expect(sum.extra).toBe(1);
  const expectedPct = Math.round(((plan.scored - plan.skipped) / (plan.scored + 2)) * 100);
  await expect(page.getByTestId('practice-result-accuracy')).toHaveText(`${expectedPct}%`);
  await expect(page.getByTestId('practice-histogram')).toBeVisible();
  // Presses were fired on the engine clock, so the timing must centre on zero.
  const timing = await page.evaluate(() => (window as any).__overtone.usePractice.getState().results.timing);
  expect(Math.abs(timing.medianMs)).toBeLessThan(10);
  await page.screenshot({ path: resolve(OUT, 'piano-results.png') });
  expect(errors).toEqual([]);
});

test('wait mode holds the song until the right keys are pressed', async ({ page }) => {
  await setup(page);
  await page.getByTestId('practice-wait').click();
  await expect(page.getByTestId('practice-wait')).toHaveAttribute('aria-pressed', 'true');
  // A count-in after every wait would be unbearable: it is suspended for the take.
  await page.evaluate(() => (window as any).__overtone.engine.setMetronome({ countInBars: 1 }));
  await page.getByTestId('practice-start').click();
  expect(await page.evaluate(() => (window as any).__overtone.engine.getState().metronome.countInBars)).toBe(0);

  // The song stops at the first chord.
  await page.waitForFunction(() => (window as any).__overtone.usePractice.getState().phase === 'waiting', undefined, {
    timeout: 15_000,
  });
  const held = await page.evaluate(() => {
    const o = (window as any).__overtone;
    const group = o.practice.waitingGroup as number[];
    return {
      playing: o.engine.isPlaying(),
      time: o.engine.getTime(),
      start: o.practice.pianoTargets[group[0]].start,
      midis: group.map((i: number) => o.practice.pianoTargets[i].midi),
      waitingFor: o.usePractice.getState().waitingFor,
    };
  });
  expect(held.playing).toBe(false);
  expect(Math.abs(held.time - held.start)).toBeLessThan(0.08);
  expect([...held.waitingFor].sort()).toEqual([...held.midis].sort());
  await expect(page.getByTestId('practice-waiting')).toBeVisible();
  await page.screenshot({ path: resolve(OUT, 'piano-waiting.png') });

  // A wrong key keeps it waiting; the right keys release it.
  await page.evaluate(() => (window as any).__fakeMidi.send([0x90, 30, 80]));
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as any).__overtone.usePractice.getState().phase)).toBe('waiting');
  await page.evaluate((midis) => midis.forEach((m: number) => (window as any).__fakeMidi.send([0x90, m, 90])), held.midis);
  await page.waitForFunction(() => (window as any).__overtone.engine.isPlaying(), undefined, { timeout: 5_000 });
  const after = await page.evaluate(() => {
    const o = (window as any).__overtone;
    const m = o.practice.pianoMatcher;
    return { phase: o.usePractice.getState().phase, waited: m.notes.filter((n: any) => n.waited).length, wrong: m.summary().wrong };
  });
  expect(after.phase).toBe('running');
  expect(after.waited).toBe(held.midis.length);
  expect(after.wrong).toBe(1);
  await page.getByTestId('practice-start').click();
  await expect(page.getByTestId('practice-start')).toHaveText(/Practice/);
  expect(await page.evaluate(() => (window as any).__overtone.engine.getState().metronome.countInBars)).toBe(1);
});

// Eighth notes for the right hand (0.25 s apart at 120 BPM) from beat 2 on.
const DENSE_ID = 'e2e-piano-dense';
const dense = fixtureScore({
  id: DENSE_ID,
  title: 'E2E Piano Dense',
  bpm: 120,
  bars: 5,
  chords: ['C'],
  melody: Array.from({ length: 28 }, (_, k) => ({ beat: 2 + k * 0.5, beats: 0.5, midi: [72, 74, 76, 77][k % 4] })),
});
const denseSong = fixtureSong(DENSE_ID, dense.duration_s, ['vocals', 'piano', 'other'], 'E2E Piano Dense');
const denseAudio = Buffer.from(wavBytes(silence(dense.duration_s, 44100), 44100));

test('timing stays exact at 70% speed, also right after pausing and resuming', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(FAKE_MIDI);
  await mockApi(page, denseSong, dense, denseAudio);
  await openPractice(page, DENSE_ID, { instrument: 'piano', level: 'full', transpose: 0 }, { hand: 'both', waitMode: false });
  await page.waitForFunction(
    () => {
      const o = (window as any).__overtone;
      return o.engine.getState().loaded && (o.practice?.pianoTargets.length ?? 0) >= 20;
    },
    undefined,
    { timeout: 30_000 },
  );
  // Slower than the recording: playback runs through the time-stretcher (a longer start lead-in).
  await page.evaluate(() => {
    const o = (window as any).__overtone;
    o.engine.setMetronome({ countInBars: 0 });
    o.engine.setSpeed(0.7);
  });
  await page.waitForFunction(() => !(window as any).__overtone.engine.getState().preparing, undefined, { timeout: 15_000 });
  await page.getByTestId('practice-start').click();
  await expect(page.getByTestId('practice-start')).toHaveText(/Stop/);

  // Press every key the moment the engine says the note sounds; pause 60 ms (song) before
  // the 12th note and resume 400 ms later, so that note comes right after the sound restarts.
  // pause() holds at the position being rendered (one output latency ahead of getTime()),
  // so the pause is triggered from that position.
  const resumedNote = await page.evaluate(() => {
    const o = (window as any).__overtone;
    const fake = (window as any).__fakeMidi;
    const targets = o.practice.pianoTargets.filter((t: any) => t.scored);
    const pauseFor = targets[11];
    let k = 0;
    let state: 'run' | 'paused' | 'resumed' = 'run';
    const ch = new MessageChannel();
    const tick = () => {
      const now = o.engine.getTime();
      const speed = o.engine.getState().speed;
      const rendered = o.engine.getRenderedTime?.() ?? now + (o.engine.getOutputLatency() + 0.005) * speed;
      if (state === 'run' && rendered >= pauseFor.start - 0.06) {
        state = 'paused';
        o.engine.pause();
        setTimeout(() => {
          state = 'resumed';
          void o.engine.play();
          ch.port2.postMessage(0);
        }, 400);
        return;
      }
      while (k < targets.length && now >= targets[k].start) {
        fake.send([0x90, targets[k].midi, 90]);
        fake.send([0x80, targets[k].midi, 0]);
        k++;
      }
      if (k < targets.length && state !== 'paused') ch.port2.postMessage(0);
    };
    ch.port1.onmessage = tick;
    tick();
    return o.practice.pianoTargets.indexOf(pauseFor);
  });

  await page.waitForFunction(() => (window as any).__overtone.usePractice.getState().phase === 'idle', undefined, { timeout: 40_000 });
  const res = await page.evaluate((i) => {
    const m = (window as any).__overtone.practice.pianoMatcher;
    return { sum: m.summary(), resumed: m.notes[i], scored: m.notes.filter((n: any) => n.status !== 'unscored').length };
  }, resumedNote);
  expect(res.sum.miss).toBe(0);
  expect(res.sum.wrong + res.sum.extra).toBe(0);
  expect(res.sum.perfect).toBeGreaterThanOrEqual(res.scored - 1);
  // The note right after the resume: judged on time (the old clock fit read it ~85 ms late).
  expect(res.resumed.status).toBe('perfect');
  expect(Math.abs(res.resumed.errorMs)).toBeLessThan(20);
  const timing = await page.evaluate(() => (window as any).__overtone.usePractice.getState().results.timing);
  expect(Math.abs(timing.medianMs)).toBeLessThan(10);
  await page.evaluate(() => (window as any).__overtone.engine.setSpeed(1));
  expect(errors).toEqual([]);
});
