/**
 * Playwright helpers for the Editor's end-to-end specs (frontend/e2e/editor-*.spec.ts).
 * Kept here because Playwright does not let one spec file import another.
 */
import type { Page } from '@playwright/test';
import type { MockBackend } from './mockBackend';

export const HARNESS = '/src/panels/editor/dev/harness.html';

export const WAVE_PREFS = {
  mode: 'waveform',
  spectral: 'split',
  timeFormat: 'time',
  followPlayhead: true,
  snap: true,
  splitRatio: 0.5,
  showLanes: { sections: true, chords: true, beats: true, lyrics: true },
};

/** Route /api/* to the mock backend, seed view preferences, and open the harness on a song. */
export async function openEditor(
  page: Page,
  backend: MockBackend,
  opts: { songId?: string | null; prefs?: Record<string, unknown> } = {},
) {
  // Only the backend API (a glob like **/api/** would also catch Vite's /src/api/ modules).
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const req = route.request();
      const res = backend.handle(req.method(), req.url());
      await route.fulfill({
        status: res.status,
        contentType: res.contentType,
        headers: res.headers,
        body: typeof res.body === 'string' ? res.body : Buffer.from(res.body),
      });
    },
  );
  const prefs = opts.prefs ?? WAVE_PREFS;
  await page.addInitScript((p) => localStorage.setItem('overtone.view.v1', JSON.stringify(p)), prefs);
  const id = opts.songId === undefined ? [...backend.songs.keys()][0] : opts.songId;
  await page.goto(`${HARNESS}${id ? `?song=${encodeURIComponent(id)}` : ''}`);
}

/** Wait until the audio engine has decoded the song (seeks before that are reset by the load). */
export async function engineReady(page: Page) {
  await page.waitForFunction(() => (window as any).__overtone?.engine?.getState().loaded === true, null, {
    timeout: 60_000,
  });
}

/** Wait for pending requests (tiles) and two animation frames. */
export async function settle(page: Page) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

export interface ViewSnapshot {
  start: number;
  end: number;
  duration: number;
  selection: { start: number; end: number } | null;
  spectral: string;
  mode: string;
  timeFormat: string;
}

export function viewState(page: Page): Promise<ViewSnapshot> {
  return page.evaluate(() => {
    const s = (window as any).__overtone.useView.getState();
    return {
      start: s.viewStart,
      end: s.viewEnd,
      duration: s.duration,
      selection: s.selection,
      spectral: s.spectral,
      mode: s.mode,
      timeFormat: s.timeFormat,
    };
  });
}

export function engineTime(page: Page): Promise<number> {
  return page.evaluate(() => (window as any).__overtone.engine.getTime());
}

/** The time axis (ruler) box in page pixels. */
export async function axisBox(page: Page) {
  const box = await page.getByTestId('editor-ruler').boundingBox();
  if (!box) throw new Error('editor ruler not visible');
  return box;
}

/** Page x of song time `t` for the current view. */
export function xOf(t: number, view: { start: number; end: number }, box: { x: number; width: number }): number {
  return box.x + ((t - view.start) / (view.end - view.start)) * box.width;
}

/** Song time at page x for the current view. */
export function tOf(x: number, view: { start: number; end: number }, box: { x: number; width: number }): number {
  return view.start + ((x - box.x) / box.width) * (view.end - view.start);
}
