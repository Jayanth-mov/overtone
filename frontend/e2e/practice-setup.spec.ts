/**
 * Practice setup bar end to end in Chrome (fake media devices): microphone
 * picker and level meter, headphones reminder, latency calibration (headless
 * Chrome has no acoustic path from speaker to microphone, so it must fail
 * cleanly with a reason), trim persistence, section looping, the Shift+P
 * command, and the graceful message when Web MIDI is missing.
 *
 * Needs the Vite dev server (see practice-sing.spec.ts).
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { ensureMicOpen, mockApi, openPractice } from '../src/practice/dev/e2e';
import { demoScore, fixtureSong, silence, wavBytes } from '../src/practice/dev/fixtures';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = resolve(ROOT, '.cache/practice-e2e');
mkdirSync(OUT, { recursive: true });

const SONG_ID = 'e2e-setup';
const score = demoScore(SONG_ID);
const song = fixtureSong(SONG_ID, score.duration_s, ['vocals', 'drums', 'bass', 'other'], 'E2E Setup');
const audio = Buffer.from(wavBytes(silence(score.duration_s, 44100), 44100));

test.use({
  launchOptions: {
    args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
  viewport: { width: 1440, height: 820 },
});

async function open(page: Page, instrument: 'voice' | 'piano' | 'guitar' = 'voice') {
  await mockApi(page, song, score, audio);
  await openPractice(page, SONG_ID, { instrument, level: 'medium', transpose: 0, capo: 0 });
  await page.waitForFunction(() => (window as any).__overtone.engine.getState().loaded, undefined, { timeout: 30_000 });
}

test('microphone, headphones reminder, calibration and trim', async ({ page }) => {
  await open(page);
  // Microphone: the fake devices are listed and the meter shows the fake input.
  await ensureMicOpen(page);
  const select = page.getByTestId('practice-mic-select');
  await expect(select).toBeVisible({ timeout: 15_000 });
  expect(await select.locator('option').count()).toBeGreaterThanOrEqual(1);
  await expect(select).toContainText(/Fake/);
  await expect
    .poll(async () => Number(await page.getByTestId('practice-mic-level').getAttribute('data-db')), { timeout: 10_000 })
    .toBeGreaterThan(-40);
  // The capture runs on the AudioWorklet, not the fallback.
  expect(await page.evaluate(() => (window as any).__overtone.practice.mic.degraded)).toBe(false);

  // Headphones reminder: acknowledging it persists.
  const phones = page.getByTestId('practice-headphones');
  await expect(phones).toBeVisible();
  await phones.click();
  await expect(phones).toBeHidden();
  expect(JSON.parse(await page.evaluate(() => localStorage.getItem('overtone.practice.v1') ?? '{}')).headphonesAck).toBe(true);

  // Calibration plays its clicks through the engine's context and listens;
  // nothing reaches the fake microphone, so it reports why it failed.
  await expect(page.getByTestId('practice-latency')).toContainText('(est.)');
  await page.getByTestId('practice-calibrate').click();
  await expect(page.getByText(/Listening…/)).toBeVisible();
  await page.screenshot({ path: resolve(OUT, 'setup-calibrating.png') });
  await page.waitForFunction(() => (window as any).__overtone.usePractice.getState().calibration.status === 'failed', undefined, {
    timeout: 15_000,
  });
  const message = await page.evaluate(() => (window as any).__overtone.usePractice.getState().calibration.message);
  expect(message).toMatch(/did not pick up the test clicks|clicks were heard|disagreed/);
  await expect(page.getByTestId('toast').filter({ hasText: 'Calibration failed' })).toBeVisible();

  // Trim slider persists.
  const trim = page.getByTestId('practice-trim');
  await trim.focus();
  for (let i = 0; i < 12; i++) await trim.press('ArrowRight');
  expect(JSON.parse(await page.evaluate(() => localStorage.getItem('overtone.practice.v1') ?? '{}')).micTrimMs).toBe(12);
});

test('practice a section, the Shift+P command and results', async ({ page }) => {
  await open(page);
  await ensureMicOpen(page);
  await page.getByTestId('practice-results-toggle').click();
  await expect(page.getByTestId('practice-sections')).toContainText('Chorus');
  // "Practice" on the Chorus row loops it and starts a take.
  await page.getByTestId('practice-loop-2').click();
  await expect(page.getByTestId('practice-start')).toHaveText(/Stop/);
  const loop = await page.evaluate(() => {
    const st = (window as any).__overtone.engine.getState();
    return { enabled: st.loopEnabled, loop: st.loop, playing: st.playing };
  });
  const chorus = score.sections[2];
  expect(loop.enabled).toBe(true);
  expect(loop.loop.start).toBeCloseTo(chorus.start_s, 3);
  expect(loop.loop.end).toBeCloseTo(chorus.end_s, 3);
  expect(loop.playing).toBe(true);
  await expect(page.getByTestId('practice-section')).toHaveValue('2');
  await page.waitForFunction((end) => (window as any).__overtone.engine.getTime() > end, chorus.start_s + 1.2, { timeout: 10_000 });
  await page.screenshot({ path: resolve(OUT, 'setup-section-loop.png') });
  // Only notes inside the looped chorus are judged; the pre-roll and the rest are skipped.
  const judged = await page.evaluate(() => {
    const p = (window as any).__overtone.practice;
    return p.singTargets.map((t: any, i: number) => ({ start: t.start, end: t.end, status: p.singScorer.notes[i].status }));
  });
  const outside = judged.filter((n: any) => n.end <= chorus.start_s || n.start >= chorus.end_s);
  expect(outside.every((n: any) => n.status === 'skipped')).toBe(true);
  expect(judged.filter((n: any) => n.status === 'miss' || n.status === 'hit').length).toBeGreaterThan(0);

  // Shift+P stops the take (the command shares the shortcut handler with the app).
  // Nothing focused, so the window-level shortcut handler gets the key.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('Shift+P');
  await expect(page.getByTestId('practice-start')).toHaveText(/Practice/);
  expect(await page.evaluate(() => (window as any).__overtone.engine.isPlaying())).toBe(false);
  // Clearing the loop from the section picker.
  await page.getByTestId('practice-section').selectOption('all');
  expect(await page.evaluate(() => (window as any).__overtone.engine.getState().loopEnabled)).toBe(false);
});

test('a browser without Web MIDI gets a clear message in piano mode', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'requestMIDIAccess', { value: undefined, configurable: true });
    delete (Navigator.prototype as any).requestMIDIAccess;
  });
  await open(page, 'piano');
  await expect(page.getByTestId('practice-midi-status')).toContainText(/no Web MIDI/i);
  await page.screenshot({ path: resolve(OUT, 'setup-no-midi.png') });
});
