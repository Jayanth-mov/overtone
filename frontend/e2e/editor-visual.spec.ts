/**
 * Visual checks of the Editor panel at 1600×1000 in Chrome, against a mocked
 * backend (page.route) serving a synthetic three-minute song: peaks, a real
 * STFT spectrogram as PNG tiles, a score with sections/chords/lyrics, and WAVs.
 *
 * Run against the editor's dev server:
 *   . scripts/env.sh && cd frontend && npx vite --config src/panels/editor/dev/vite.config.ts &
 *   OVERTONE_URL=http://127.0.0.1:5183 npx playwright test e2e/editor-visual.spec.ts
 * Screenshots land in .cache/editor-shots/ for review against the reference look.
 */
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { allStages, stageState } from '../src/editor/testing/demoSong';
import { engineReady, openEditor, settle, WAVE_PREFS } from '../src/editor/testing/e2e';
import { buildMockSong, MockBackend, type MockSong } from '../src/editor/testing/mockBackend';

const SHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.cache/editor-shots');

let demo: MockSong;

test.beforeAll(() => {
  demo = buildMockSong((d) => deflateSync(d));
  mkdirSync(SHOTS, { recursive: true });
});

function backendWith(patch?: (s: MockSong) => MockSong): MockBackend {
  const copy: MockSong = { ...demo, song: { ...demo.song, stages: { ...demo.song.stages } } };
  return new MockBackend().add(patch ? patch(copy) : copy);
}

async function shot(page: Page, name: string) {
  await settle(page);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

test.describe('editor visuals', () => {
  test('empty state', async ({ page }) => {
    await openEditor(page, new MockBackend(), { songId: null });
    await expect(page.getByTestId('editor')).toHaveAttribute('data-state', 'empty');
    await expect(page.getByText('No song open')).toBeVisible();
    // Nothing to play: the transport is disabled.
    await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeDisabled();
    await shot(page, '01-empty');
  });

  test('waveform + spectral display', async ({ page }) => {
    await openEditor(page, backendWith());
    await expect(page.getByTestId('editor-waveform')).toHaveAttribute('data-status', 'ready');
    await expect(page.getByTestId('editor-spectral')).toHaveAttribute('data-status', 'ready');
    await engineReady(page);
    // Playhead and a selection, like the reference screenshot.
    await page.evaluate(() => {
      const o = window.__overtone as any;
      o.engine.seek(39.1);
      o.useView.getState().setSelection({ start: 52.9, end: 72.9 });
    });
    await expect(page.getByTestId('editor-timecode')).toHaveText('0:39.100');
    await expect(page.getByTestId('editor-playhead')).toBeVisible();
    await shot(page, '02-waveform-split');
  });

  test('waveform only and spectral only', async ({ page }) => {
    await openEditor(page, backendWith(), { prefs: { ...WAVE_PREFS, spectral: 'off' } });
    await expect(page.getByTestId('editor-waveform')).toHaveAttribute('data-status', 'ready');
    await expect(page.getByTestId('editor-spectral')).toHaveCount(0);
    await shot(page, '03-waveform-only');
    await page.keyboard.press('Shift+D'); // off -> split
    await expect(page.getByTestId('editor-spectral')).toBeVisible();
    await page.keyboard.press('Shift+D'); // split -> only
    await expect(page.getByTestId('editor-waveform')).toHaveCount(0);
    await expect(page.getByTestId('editor-spectral')).toHaveAttribute('data-status', 'ready');
    await shot(page, '04-spectral-only');
  });

  test('zoomed in, bars and beats', async ({ page }) => {
    await openEditor(page, backendWith(), { prefs: { ...WAVE_PREFS, timeFormat: 'bars' } });
    await expect(page.getByTestId('editor-waveform')).toHaveAttribute('data-status', 'ready');
    await engineReady(page);
    await page.evaluate(() => {
      const o = window.__overtone as any;
      o.useView.getState().setView(50.2, 64.5);
      o.engine.seek(55.3);
    });
    // Bar 22 starts at 0.42 + 21 × 2.5 = 52.92 s; 55.3 s is in its 4th beat.
    await expect(page.getByTestId('editor-timecode')).toHaveText(/^22\.4\.\d{3}$/);
    await shot(page, '05-zoomed-bars');
  });

  test('multitrack', async ({ page }) => {
    await openEditor(page, backendWith(), { prefs: { ...WAVE_PREFS, mode: 'multitrack' } });
    for (const stem of ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other', 'mix']) {
      await expect(page.getByTestId(`editor-track-${stem}`).locator('[data-status]')).toHaveAttribute('data-status', 'ready');
    }
    await engineReady(page);
    await page.waitForFunction(() => (window as any).__overtone.engine.getState().availableStems.length === 6, null, { timeout: 60_000 });
    await page.evaluate(async () => {
      const o = window.__overtone as any;
      o.useView.getState().setView(0, 91);
      o.engine.setSource('stems');
      o.engine.seek(61.6);
      await o.engine.play(); // live track meters with their peak-hold lines
    });
    await page.waitForTimeout(700);
    await page.screenshot({ path: path.join(SHOTS, '06-multitrack.png') });
    await page.evaluate(() => (window.__overtone as any).engine.pause());
  });

  test('processing: preparing audio', async ({ page }) => {
    const backend = backendWith((s) => ({
      ...s,
      song: {
        ...s.song,
        status: 'processing',
        stems: [],
        has_score: false,
        stages: { ...allStages('pending', s.song.created_at), ingest: { ...stageState('running', s.song.created_at, 0.35), message: 'Decoding audio' } },
      },
    }));
    await openEditor(page, backend);
    await expect(page.getByTestId('editor')).toHaveAttribute('data-state', 'preparing');
    await expect(page.getByText('Preparing “Night River”')).toBeVisible();
    await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '35');
    await shot(page, '07-preparing');
  });

  test('processing: waveform before stems and score', async ({ page }) => {
    const backend = backendWith((s) => ({
      ...s,
      song: {
        ...s.song,
        status: 'processing',
        stems: [],
        has_score: false,
        stages: {
          ...allStages('pending', s.song.created_at),
          ingest: stageState('done', s.song.created_at),
          rhythm: stageState('done', s.song.created_at),
          separate: { ...stageState('running', s.song.created_at, 0.42), message: 'chunk 12/28' },
        },
      },
    }));
    await openEditor(page, backend, { prefs: { ...WAVE_PREFS, mode: 'multitrack' } });
    await expect(page.getByTestId('editor-stems-placeholder')).toContainText('Separating stems… 42%');
    await expect(page.getByTestId('editor-track-mix').locator('[data-status]')).toHaveAttribute('data-status', 'ready');
    await expect(page.getByText('Separating stems 42%')).toBeVisible(); // transport status
    await shot(page, '08-separating-multitrack');
    await page.evaluate(() => (window.__overtone as any).useView.getState().setMode('waveform'));
    await expect(page.getByTestId('editor-waveform')).toHaveAttribute('data-status', 'ready');
    await shot(page, '09-separating-waveform');
  });

  test('missing spectrogram', async ({ page }) => {
    const backend = backendWith((s) => ({ ...s, spectrogram: null }));
    await openEditor(page, backend);
    await expect(page.getByTestId('editor-spectral')).toHaveAttribute('data-status', 'missing');
    await expect(page.getByTestId('editor-waveform')).toHaveAttribute('data-status', 'ready');
    await shot(page, '10-missing-spectrogram');
  });
});
