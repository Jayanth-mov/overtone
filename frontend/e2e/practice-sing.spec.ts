/**
 * Sing mode end to end in Chrome: a fake microphone plays a generated WAV (a
 * sung A4 with vibrato, looped), the backend is mocked, and the sing lane has
 * to detect the pitch and score a melody built so that a constant A must hit
 * the A notes (including A3 and A5, octave-folded) and miss the D#5 and E5.
 *
 * Runs against the Vite dev server (the practice harness page). Start it without hot
 * reload, so edits elsewhere in the repo cannot reload the page mid-test:
 *   cd frontend && npx vite --config src/practice/dev/vite.e2e.config.ts --port 5185 --strictPort
 * and run
 *   PRACTICE_URL=http://127.0.0.1:5185 npx playwright test e2e/practice-sing.spec.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { ensureMicOpen, mockApi, openPractice } from '../src/practice/dev/e2e';
import { fixtureScore, fixtureSong, silence, voiceTone, wavBytes } from '../src/practice/dev/fixtures';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = resolve(ROOT, '.cache/practice-e2e');
mkdirSync(OUT, { recursive: true });
const MIC_WAV = resolve(OUT, 'mic-a4.wav');
writeFileSync(MIC_WAV, wavBytes(voiceTone(69, 6, 48000, 0.3), 48000));

const SONG_ID = 'e2e-sing';

// A4 hit · A3 hit (octave) · D#5 miss (tritone) · A4 hit · E5 miss (fifth) · A5 hit (octave).
const MELODY = [
  { beat: 2, beats: 2, midi: 69, lyric: 'la' },
  { beat: 4.5, beats: 2, midi: 57, lyric: 'la' },
  { beat: 7, beats: 2, midi: 75, lyric: 'la' },
  { beat: 9.5, beats: 2, midi: 69, lyric: 'la' },
  { beat: 12, beats: 2, midi: 76, lyric: 'la' },
  { beat: 14.5, beats: 2, midi: 81, lyric: 'la' },
];
const EXPECTED = ['hit', 'hit', 'miss', 'hit', 'miss', 'hit'];

const score = fixtureScore({ id: SONG_ID, title: 'E2E Sing', bpm: 100, bars: 5, chords: ['A', 'D'], melody: MELODY });
const song = fixtureSong(SONG_ID, score.duration_s, ['vocals', 'other'], 'E2E Sing');
const audio = Buffer.from(wavBytes(silence(score.duration_s, 44100), 44100));

test.use({
  launchOptions: {
    args: [
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${MIC_WAV}`,
    ],
  },
  viewport: { width: 1440, height: 820 },
});

test('sing lane detects the sung pitch and scores the melody', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await mockApi(page, song, score, audio);
  await openPractice(page, SONG_ID, { instrument: 'voice', level: 'full', transpose: 0, vocalRange: null, simpleChords: false });
  await expect(page.getByTestId('practice-panel')).toBeVisible();
  await expect(page.getByTestId('practice-sing-lane')).toBeVisible();

  // Song, score and the vocals stem are loaded; targets come from arrange().
  await page.waitForFunction(
    () => {
      const o = (window as any).__overtone;
      const st = o.engine.getState();
      return st.loaded && st.availableStems.includes('vocals') && o.practice?.singTargets.length === 6;
    },
    undefined,
    { timeout: 30_000 },
  );

  // The microphone opens (permission is pre-granted) and the meter shows the fake input.
  await ensureMicOpen(page);
  await expect
    .poll(async () => Number(await page.getByTestId('practice-mic-level').getAttribute('data-db')), { timeout: 10_000 })
    .toBeGreaterThan(-30);

  await page.getByTestId('practice-start').click();
  await expect(page.getByTestId('practice-start')).toHaveText(/Stop/);

  // While practicing, the vocals stem is lowered.
  const duck = await page.evaluate(() => {
    const st = (window as any).__overtone.engine.getState();
    return { source: st.source, gain: st.stems.vocals.gain };
  });
  expect(duck.source).toBe('stems');
  expect(duck.gain).toBeCloseTo(0.15, 5);

  // Mid-song: the live readout shows the detected A at ~440 Hz.
  await page.waitForFunction(() => (window as any).__overtone.engine.getTime() > 3.2, undefined, { timeout: 15_000 });
  await expect(page.getByTestId('practice-pitch-readout')).toHaveText(/A[345] 4[34]\d\.\d Hz/, { timeout: 5_000 });
  const pitch = await page.evaluate(() => (window as any).__overtone.practice.livePitch);
  expect(Math.abs(pitch.hz / 440 - 1)).toBeLessThan(0.02);
  await page.screenshot({ path: resolve(OUT, 'sing-running.png') });

  // The take ends with the song; judgments and results.
  await page.waitForFunction(() => (window as any).__overtone.usePractice.getState().phase === 'idle', undefined, {
    timeout: 30_000,
  });
  const statuses = await page.evaluate(() => (window as any).__overtone.practice.singScorer.notes.map((n: any) => n.status));
  expect(statuses).toEqual(EXPECTED);
  await expect(page.getByTestId('practice-result-accuracy')).toHaveText('67%');
  await expect(page.getByTestId('practice-results')).toContainText('4 of 6 notes');
  const trace = await page.evaluate(() => (window as any).__overtone.practice.trace.count);
  expect(trace).toBeGreaterThan(300);

  // The mix is restored afterwards.
  const restored = await page.evaluate(() => {
    const st = (window as any).__overtone.engine.getState();
    return { source: st.source, gain: st.stems.vocals.gain };
  });
  expect(restored).toEqual({ source: 'mix', gain: 1 });
  await page.screenshot({ path: resolve(OUT, 'sing-results.png') });
  expect(errors).toEqual([]);
});
