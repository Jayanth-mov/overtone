/**
 * Shared Playwright helpers for the practice e2e specs (frontend/e2e/practice-*.spec.ts).
 * Node-side only; never imported by the app.
 */
import type { Page } from '@playwright/test';
import type { Score, Song } from '../../score/types';

/**
 * Where to run: PRACTICE_URL (the Vite dev server, which also serves the
 * stand-alone harness page), else OVERTONE_URL (the app served by the
 * backend), else the practice dev server port.
 */
export const PRACTICE_BASE = process.env.PRACTICE_URL ?? process.env.OVERTONE_URL ?? 'http://127.0.0.1:5185';

/** PRACTICE_E2E_APP=1 runs the specs inside the full app shell instead of the harness. */
const IN_APP = process.env.PRACTICE_E2E_APP === '1';

/** Answer every /api request in the browser: one song, its score and silent (or given) audio. */
export async function mockApi(page: Page, song: Song, score: Score, audio: Buffer): Promise<void> {
  // Match on the path prefix: a glob like **/api/** would also catch Vite's /src/api/client.ts module.
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/songs') return route.fulfill({ json: [song] });
      if (path === `/api/songs/${song.id}`) return route.fulfill({ json: song });
      if (path === `/api/songs/${song.id}/score`) return route.fulfill({ json: score });
      if (path.startsWith(`/api/songs/${song.id}/audio/`)) return route.fulfill({ body: audio, contentType: 'audio/wav' });
      if (path === '/api/events') return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': ok\n\n' });
      return route.fulfill({ status: 404, json: { detail: 'not mocked in practice e2e' } });
    },
  );
}

/**
 * Open the practice harness (dev server) or the app itself, wait for the song
 * list, bring the Practice panel to front, pick the instrument and select the song.
 */
export async function openPractice(
  page: Page,
  songId: string,
  interpretation: Record<string, unknown>,
  practiceSettings: Record<string, unknown> = {},
): Promise<void> {
  const res = IN_APP ? null : await page.goto(`${PRACTICE_BASE}/src/practice/dev/harness.html`);
  if (!res || res.status() !== 200) await page.goto(`${PRACTICE_BASE}/`);
  await page.waitForFunction(() => !!(window as any).__overtone?.useUi && !!(window as any).__overtone?.useLibrary);
  await page.waitForFunction(() => (window as any).__overtone.useLibrary.getState().order.length > 0, undefined, {
    timeout: 30_000,
  });
  await page.evaluate(
    ([id, interp, settings]) => {
      const o = (window as any).__overtone;
      // Harmless in the harness; in the app it brings the Practice tab to front.
      o.useUi.getState().focusPanel('practice');
      o.useInterpretation.getState().set(interp);
      if (Object.keys(settings).length) o.usePractice?.getState().setSettings(settings);
      o.useLibrary.getState().select(id);
    },
    [songId, interpretation, practiceSettings] as const,
  );
}

/**
 * Make sure the microphone is open: click "Enable microphone" when it is
 * offered (and enabled), otherwise wait for the auto-open to finish.
 */
export async function ensureMicOpen(page: Page, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const button = page.getByTestId('practice-mic-enable');
  while (Date.now() < deadline) {
    const status = await page.evaluate(() => (window as any).__overtone?.practice?.mic.status ?? 'closed');
    if (status === 'open') return;
    if (status !== 'opening' && (await button.isVisible().catch(() => false)) && (await button.isEnabled().catch(() => false))) {
      await button.click({ timeout: 2_000 }).catch(() => undefined);
    }
    await page.waitForTimeout(200);
  }
  throw new Error('the microphone did not open');
}
