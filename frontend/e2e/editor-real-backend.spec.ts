/**
 * The Editor against the REAL backend: a real song goes through the real ingest
 * (ffmpeg, peaks, spectrogram tiles), separation, analysis and score builder,
 * and the editor fills in as the pipeline runs. The ML tools are the backend's
 * fake tools (backend/tests/fake_tools: fast, deterministic, schema-valid
 * output), so this needs no models and no ML lock.
 *
 * Skipped unless OVERTONE_REAL_BACKEND=1. Start the backend on the editor's port
 * with a scratch library, serving a production build of the frontend:
 *
 *   . scripts/env.sh && cd frontend && npx vite build --outDir ../.cache/build-editor-review
 *   R="$PWD/.." OVERTONE_DATA_DIR="$R/.cache/editor-review/data" OVERTONE_MODELS_DIR="$R/.cache/editor-review/models" \
 *     OVERTONE_TOOLS_DIR="$R/backend/tests/fake_tools" OVERTONE_TOOL_LAUNCHER=python OVERTONE_MLRUN=none \
 *     OVERTONE_FRONTEND_DIST="$R/.cache/build-editor-review" FAKE_DELAY=0.4 \
 *     uv run --project ../backend python -m overtone --port 5183 &
 *   OVERTONE_REAL_BACKEND=1 OVERTONE_URL=http://127.0.0.1:5183 npx playwright test e2e/editor-real-backend.spec.ts
 *
 * The song is data/test-songs/let_it_in.mp3 (CC BY 4.0, see fixtures/real_songs.json;
 * fetch it with scripts/fetch-test-songs.sh), or OVERTONE_SONG=<path>.
 * Screenshots: .cache/editor-shots/real-*.png.
 */
import { expect, test, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WAVE_PREFS, settle, viewState } from '../src/editor/testing/e2e';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = path.join(ROOT, '.cache/editor-shots');
const SONG = process.env.OVERTONE_SONG ?? path.join(ROOT, 'data/test-songs/let_it_in.mp3');

test.skip(process.env.OVERTONE_REAL_BACKEND !== '1', 'needs a running backend with the fake tools (see the header)');
// A Retina-class display: the real 2048 × 512 tiles and DPR-2 canvases are the expensive case.
test.use({ deviceScaleFactor: 2 });

/** Screenshot of the Editor panel at css size even on the DPR-2 page. */
const snap = (page: Page, name: string) => page.getByTestId('editor').screenshot({ path: path.join(SHOTS, name), scale: 'css' });

/** The song this run imported; deleted afterwards so the library (and the disk) does not grow. */
let uploadedId: string | null = null;
test.afterEach(async ({ request }) => {
  if (uploadedId) await request.delete(`/api/songs/${encodeURIComponent(uploadedId)}`);
  uploadedId = null;
});

/** Song record as the app's library sees it. */
function songState(page: Page, id: string) {
  return page.evaluate((songId) => {
    const s = (window as any).__overtone.useLibrary.getState().songs[songId];
    return s ? { status: s.status as string, stems: s.stems as string[], hasScore: s.has_score as boolean, duration: s.duration_s as number } : null;
  }, id);
}

test('a real song fills the editor in as the pipeline runs', async ({ page, request }) => {
  test.setTimeout(600_000);
  test.skip(!existsSync(SONG), `song file missing: ${SONG}`);
  mkdirSync(SHOTS, { recursive: true });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await page.addInitScript((p) => localStorage.setItem('overtone.view.v1', JSON.stringify(p)), WAVE_PREFS);
  await page.goto('/');
  await page.waitForFunction(() => !!(window as any).__overtone?.useLibrary);

  const res = await request.post('/api/songs', {
    multipart: {
      file: { name: path.basename(SONG), mimeType: 'audio/mpeg', buffer: readFileSync(SONG) },
      quality: 'fast',
    },
  });
  expect(res.ok(), await res.text()).toBe(true);
  const song = (await res.json()) as { id: string; duration_s: number };
  uploadedId = song.id;

  await page.waitForFunction((id) => !!(window as any).__overtone.useLibrary.getState().songs[id], song.id, { timeout: 30_000 });
  await page.evaluate((id) => (window as any).__overtone.useLibrary.getState().select(id), song.id);

  // 1. The waveform and the spectral display appear as soon as ingest is done.
  await expect(page.getByTestId('editor-waveform')).toHaveAttribute('data-status', 'ready', { timeout: 180_000 });
  await expect(page.getByTestId('editor-spectral')).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
  let v = await viewState(page);
  expect(v.duration).toBeCloseTo(song.duration_s, 3);
  expect([v.start, v.end]).toEqual([0, v.duration]);
  await settle(page);
  await snap(page, 'real-1-ingested.png');

  // 2. Everything else arrives: stems, then the score (grid, sections, chords, lyrics).
  await expect
    .poll(async () => (await songState(page, song.id))?.status, { timeout: 400_000, intervals: [1000] })
    .toBe('ready');
  const done = (await songState(page, song.id))!;
  expect(done.stems.length).toBeGreaterThan(0);
  expect(done.hasScore).toBe(true);
  await page.waitForFunction((id) => !!(window as any).__overtone.useLibrary.getState().scores[id], song.id, { timeout: 30_000 });
  // The lanes the score has are drawn; the header grows by their height.
  await expect.poll(async () => (await page.getByTestId('editor-ruler').boundingBox())!.height, { timeout: 30_000 }).toBeGreaterThan(40);

  await page.waitForFunction(() => (window as any).__overtone.engine.getState().loaded === true, null, { timeout: 120_000 });
  await page.evaluate(() => {
    const o = (window as any).__overtone;
    o.engine.seek(31.2);
    o.useView.getState().setSelection({ start: 40, end: 52 });
  });
  await settle(page);
  await snap(page, 'real-2-analysed.png');
  // The whole workspace too; the page itself never moves (the workspace stays in the window).
  expect(await page.evaluate(() => [document.scrollingElement!.scrollTop, document.scrollingElement!.scrollLeft])).toEqual([0, 0]);
  await page.screenshot({ path: path.join(SHOTS, 'real-2-app.png'), scale: 'css' });

  // Keyboard shortcuts reach the editor after a click in it, even when a text field
  // elsewhere (the Files panel's filter) had the focus.
  const filter = page.getByPlaceholder('Filter').first();
  if (await filter.isVisible()) {
    await filter.click();
    const wave = (await page.getByTestId('editor-waveform').boundingBox())!;
    await page.mouse.click(wave.x + wave.width * 0.3, wave.y + wave.height / 2);
    const before = await viewState(page);
    await page.keyboard.press('=');
    const after = await viewState(page);
    expect(after.end - after.start).toBeLessThan(before.end - before.start);
    expect(await filter.inputValue()).toBe('');
  }

  // 3. Zoomed in on real data, bars:beats from the real score's tempo map.
  await page.evaluate(() => {
    const o = (window as any).__overtone;
    o.useView.getState().setTimeFormat('bars');
    o.useView.getState().setView(28, 38);
  });
  await expect(page.getByTestId('editor-timecode')).toHaveText(/^\d+\.\d\.\d{3}$/);
  await settle(page);
  await snap(page, 'real-3-zoomed-bars.png');

  // 4. Multitrack with the real stems' peaks.
  await page.evaluate(() => {
    const o = (window as any).__overtone;
    o.useView.getState().setTimeFormat('time');
    o.useView.getState().setMode('multitrack');
    o.useView.getState().zoomFull();
  });
  for (const stem of done.stems) {
    await expect(page.getByTestId(`editor-track-${stem}`).locator('[data-status]')).toHaveAttribute('data-status', 'ready', {
      timeout: 120_000,
    });
  }
  await settle(page);
  await snap(page, 'real-4-multitrack.png');
  v = await viewState(page);
  expect(v.mode).toBe('multitrack');

  // 5. Continuous zoom over the real spectrogram tiles at DPR 2: every editor canvas
  // redraws each frame, from the whole song down to a few seconds and back.
  await page.evaluate(() => {
    const o = (window as any).__overtone;
    o.useView.getState().setMode('waveform');
    o.useView.getState().setSpectral('split');
    o.useView.getState().zoomFull();
  });
  await expect(page.getByTestId('editor-spectral')).toHaveAttribute('data-status', 'ready');
  await settle(page);
  const zoom = await page.evaluate(
    () =>
      new Promise<{ frames: number; avg: number; p95: number }>((resolve) => {
        const s = () => (window as any).__overtone.useView.getState();
        const times: number[] = [];
        let last = performance.now();
        const start = last;
        const step = (now: number) => {
          times.push(now - last);
          last = now;
          // 3 s in, 3 s out: about 240 s down to 4 s, anchored at 100 s.
          s().zoomBy(now - start < 3000 ? 1.024 : 1 / 1.024, 100);
          if (now - start < 6000) requestAnimationFrame(step);
          else {
            const sorted = times.slice(1).sort((a, b) => a - b);
            resolve({
              frames: sorted.length,
              avg: sorted.reduce((a, b) => a + b, 0) / sorted.length,
              p95: sorted[Math.floor(sorted.length * 0.95)],
            });
          }
        };
        requestAnimationFrame(step);
      }),
  );
  console.log(`real tiles, DPR 2: zoom ${zoom.frames} frames, avg ${zoom.avg.toFixed(1)} ms, p95 ${zoom.p95.toFixed(1)} ms`);
  expect(zoom.avg).toBeLessThan(25);

  expect(errors, errors.join('\n')).toEqual([]);
});
