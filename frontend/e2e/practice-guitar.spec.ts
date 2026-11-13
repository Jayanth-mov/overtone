/**
 * Guitar chords end to end in Chrome: the fake microphone strums an A minor
 * chord over and over; the chart is Am | C | Am | E. The analyser → chroma →
 * chord check pipeline must pass both Am bars and fail C (A is foreign) and
 * E (2 of its 3 tones missing).
 *
 * Needs the Vite dev server (see practice-sing.spec.ts).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { ensureMicOpen, mockApi, openPractice } from '../src/practice/dev/e2e';
import { fixtureScore, fixtureSong, silence, strumLoop, wavBytes } from '../src/practice/dev/fixtures';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = resolve(ROOT, '.cache/practice-e2e');
mkdirSync(OUT, { recursive: true });
const MIC_WAV = resolve(OUT, 'mic-am-strum.wav');
// x02210: A2 E3 A3 C4 E4, strummed every 1.2 s.
writeFileSync(MIC_WAV, wavBytes(strumLoop([45, 52, 57, 60, 64], 7.2, 1.2, 48000, 0.4), 48000));

const SONG_ID = 'e2e-guitar';
const score = fixtureScore({ id: SONG_ID, title: 'E2E Guitar', bpm: 100, bars: 4, chords: ['Am', 'C', 'Am', 'E'] });
const song = fixtureSong(SONG_ID, score.duration_s, ['vocals', 'guitar', 'other'], 'E2E Guitar');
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

test('guitar mode passes the strummed chord and fails the others', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await mockApi(page, song, score, audio);
  await openPractice(page, SONG_ID, { instrument: 'guitar', level: 'medium', capo: 0, transpose: 0, simpleChords: false });
  await expect(page.getByTestId('practice-guitar')).toBeVisible();
  await page.waitForFunction(
    () => {
      const o = (window as any).__overtone;
      const st = o.engine.getState();
      return st.loaded && st.availableStems.includes('guitar') && o.practice?.chordTargets.length === 4;
    },
    undefined,
    { timeout: 30_000 },
  );
  const symbols = await page.evaluate(() => (window as any).__overtone.practice.chordTargets.map((t: any) => t.symbol));
  expect(symbols).toEqual(['Am', 'C', 'Am', 'E']);

  await ensureMicOpen(page);

  // Before starting, the live meter already judges the chord at the playhead (Am).
  await expect(page.getByTestId('practice-chroma-verdict')).toContainText('Am sounds right', { timeout: 10_000 });

  await page.getByTestId('practice-start').click();
  const duck = await page.evaluate(() => (window as any).__overtone.engine.getState().stems.guitar.gain);
  expect(duck).toBeCloseTo(0.3, 5);
  await page.waitForFunction(() => (window as any).__overtone.engine.getTime() > 3.6, undefined, { timeout: 15_000 });
  await page.screenshot({ path: resolve(OUT, 'guitar-running.png') });

  await page.waitForFunction(() => (window as any).__overtone.usePractice.getState().phase === 'idle', undefined, {
    timeout: 30_000,
  });
  const chords = await page.evaluate(() =>
    (window as any).__overtone.practice.guitarScorer.chords.map((c: any) => ({ status: c.status, heard: c.heard, last: c.last })),
  );
  expect(chords.map((c: any) => c.status)).toEqual(['pass', 'fail', 'pass', 'fail']);
  expect(chords.every((c: any) => c.heard)).toBe(true);
  // Why C failed: the strummed A is foreign to C (and its G is missing).
  expect(chords[1].last.foreign).toContain(9);
  expect(chords[1].last.missing).toContain(7);
  // E failed because two of its three tones were missing.
  expect(chords[3].last.ratio).toBeLessThan(0.6);
  await expect(page.getByTestId('practice-result-accuracy')).toHaveText('50%');
  await page.screenshot({ path: resolve(OUT, 'guitar-results.png') });
  expect(errors).toEqual([]);
});
