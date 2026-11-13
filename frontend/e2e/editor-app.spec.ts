/**
 * The Editor inside the real app workspace (shell, dock layout, other panels),
 * against the mocked backend. Screenshots go to .cache/editor-shots/app-*.png.
 *
 *   OVERTONE_URL=http://127.0.0.1:5183 npx playwright test e2e/editor-app.spec.ts
 */
import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { engineReady, settle, WAVE_PREFS } from '../src/editor/testing/e2e';
import { buildMockSong, MockBackend } from '../src/editor/testing/mockBackend';

const SHOTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.cache/editor-shots');

test('editor in the app workspace', async ({ page }) => {
  mkdirSync(SHOTS, { recursive: true });
  const demo = buildMockSong((d) => deflateSync(d));
  const backend = new MockBackend().add(demo);
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const res = backend.handle(route.request().method(), route.request().url());
      await route.fulfill({
        status: res.status,
        contentType: res.contentType,
        headers: res.headers,
        body: typeof res.body === 'string' ? res.body : Buffer.from(res.body),
      });
    },
  );
  await page.addInitScript((p) => localStorage.setItem('overtone.view.v1', JSON.stringify(p)), WAVE_PREFS);
  await page.goto('/');
  await page.waitForFunction(() => Object.keys((window as any).__overtone?.useLibrary?.getState().songs ?? {}).length > 0);
  await page.evaluate((id) => (window as any).__overtone.useLibrary.getState().select(id), demo.song.id);
  await expect(page.getByTestId('editor-waveform')).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
  await engineReady(page);
  await page.evaluate(() => {
    const o = (window as any).__overtone;
    o.engine.seek(39.1);
    o.useView.getState().setSelection({ start: 52.92, end: 72.92 });
  });
  await settle(page);
  await page.screenshot({ path: path.join(SHOTS, 'app-waveform.png') });

  await page.evaluate(() => (window as any).__overtone.useView.getState().setMode('multitrack'));
  await expect(page.getByTestId('editor-track-mix').locator('[data-status]')).toHaveAttribute('data-status', 'ready');
  await settle(page);
  await page.screenshot({ path: path.join(SHOTS, 'app-multitrack.png') });
  // The page itself never scrolls: the whole workspace stays in the window.
  expect(await page.evaluate(() => [document.scrollingElement!.scrollTop, document.scrollingElement!.scrollLeft])).toEqual([0, 0]);
});

test.describe('rendering cost on a Retina-class display', () => {
  test.use({ deviceScaleFactor: 2 });

  test('canvases redraw only on change; zooming stays near 60 fps', async ({ page }) => {
    mkdirSync(SHOTS, { recursive: true });
    const demo = buildMockSong((d) => deflateSync(d));
    const backend = new MockBackend().add(demo);
    await page.route(
      (url) => url.pathname.startsWith('/api/'),
      async (route) => {
        const res = backend.handle(route.request().method(), route.request().url());
        await route.fulfill({
          status: res.status,
          contentType: res.contentType,
          headers: res.headers,
          body: typeof res.body === 'string' ? res.body : Buffer.from(res.body),
        });
      },
    );
    // Count canvas renders: CanvasLayer asks for the 2D context once per draw.
    await page.addInitScript(() => {
      const orig = HTMLCanvasElement.prototype.getContext;
      (window as any).__canvasRenders = 0;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: any[]) {
        if (this.closest('.ot-ed')) (window as any).__canvasRenders++;
        return (orig as any).apply(this, args);
      } as any;
    });
    await page.addInitScript((p) => localStorage.setItem('overtone.view.v1', JSON.stringify(p)), WAVE_PREFS);
    await page.goto('/');
    await page.waitForFunction(() => Object.keys((window as any).__overtone?.useLibrary?.getState().songs ?? {}).length > 0);
    await page.evaluate((id) => (window as any).__overtone.useLibrary.getState().select(id), demo.song.id);
    await expect(page.getByTestId('editor-waveform')).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await engineReady(page);
    await settle(page);

    // Once loading has finished (tiles decode a little after the network goes quiet),
    // a full second passes without a single canvas redraw.
    const idle = await page.evaluate(async () => {
      const w = window as any;
      for (let attempt = 0; attempt < 5; attempt++) {
        const before = w.__canvasRenders;
        await new Promise((r) => setTimeout(r, 1000));
        if (w.__canvasRenders === before) return 0;
      }
      return -1;
    });
    expect(idle).toBe(0);

    // Playing: the playhead moves every frame, but canvases only redraw when the
    // highlighted section/chord/word changes (a few times per second at most).
    const playing = await page.evaluate(async () => {
      const w = window as any;
      w.__overtone.engine.seek(20);
      await w.__overtone.engine.play();
      const before = w.__canvasRenders;
      await new Promise((r) => setTimeout(r, 2000));
      w.__overtone.engine.pause();
      return w.__canvasRenders - before;
    });
    expect(playing).toBeLessThan(30);

    // Continuous zoom: one view change per frame for 2 s.
    const zoom = await page.evaluate(
      () =>
        new Promise<{ frames: number; avg: number; p95: number }>((resolve) => {
          const w = window as any;
          const times: number[] = [];
          let last = performance.now();
          const start = last;
          const step = (now: number) => {
            times.push(now - last);
            last = now;
            const s = w.__overtone.useView.getState();
            s.zoomBy(times.length % 120 < 60 ? 1.03 : 1 / 1.03, 90);
            if (now - start < 2000) requestAnimationFrame(step);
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
    console.log(`zoom: ${zoom.frames} frames, avg ${zoom.avg.toFixed(1)} ms, p95 ${zoom.p95.toFixed(1)} ms (DPR 2)`);
    expect(zoom.avg).toBeLessThan(25);

    await page.evaluate(() => (window as any).__overtone.useView.getState().setView(50.2, 64.5));
    await settle(page);
    // The workspace itself never scrolls (nothing may push the page out of place).
    expect(await page.evaluate(() => document.scrollingElement?.scrollTop ?? 0)).toBe(0);
    await page.locator('#ot-editor-main').screenshot({ path: path.join(SHOTS, 'app-retina-detail.png') });
  });
});
