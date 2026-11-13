/**
 * Sheet, Chords & Lyrics and Interpretation panels against a mocked backend.
 *
 * Run against any server that serves the frontend (no backend needed; /api is mocked):
 *   npx vite build --outDir ../.cache/build-sheet && npx vite preview --outDir ../.cache/build-sheet --port 5184
 *   OVERTONE_URL=http://127.0.0.1:5184 npx playwright test e2e/sheet-panels.spec.ts
 * (A dev server works too, but reloads the page whenever a source file changes.)
 * Set SHEET_SHOTS=<dir> to also save screenshots of the main states.
 */
import { expect, test, type Page, type Route } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_OVERRIDES, STAGE_ORDER, type Score, type Song, type StageName, type StageState } from '../src/score/types';
import { makeScore } from '../src/score/interpret/fixtures';

const SHOTS = process.env.SHEET_SHOTS ?? '';

function stages(): Record<StageName, StageState> {
  const out = {} as Record<StageName, StageState>;
  for (const s of STAGE_ORDER) {
    out[s] = { status: 'done', progress: 1, message: null, started_at: '2026-11-12T10:00:00Z', finished_at: '2026-11-12T10:01:00Z', error: null, model: 'fixture' };
  }
  return out;
}

function song(score: Score, id: string, title: string, artist: string | null = 'The Fixtures'): Song {
  return {
    id,
    title,
    artist,
    filename: `${id}.wav`,
    created_at: '2026-11-12T10:00:00Z',
    duration_s: score.duration_s,
    sample_rate: 44100,
    channels: 2,
    size_bytes: 1_000_000,
    status: 'ready',
    stages: stages(),
    stems: ['vocals', 'drums', 'bass', 'other'],
    has_score: true,
    options: { quality: 'fast', language: 'en' },
    overrides: { ...DEFAULT_OVERRIDES },
  };
}

/** 8 kHz mono WAV of `seconds` of a quiet tone (for engines that decode the mix). */
function wav(seconds: number): Buffer {
  const rate = 8000;
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 2000), 44 + i * 2);
  return buf;
}

/** Real score-builder output for the fixtures module's ground truth (see src/score/interpret/testkit.ts). */
function builtScore(name: string): Score {
  return JSON.parse(readFileSync(path.resolve(process.cwd(), 'src/score/interpret/testdata', `${name}.score.json`), 'utf8')) as Score;
}

const SCORES: Record<string, Score> = {
  'synth-pop': builtScore('synth_pop'),
  'synth-waltz': builtScore('synth_waltz'),
  'river-song': makeScore({ title: 'River Song', bars: 24, pickup: 480, busy: true, seed: 5, intro: 0, progression: ['C', 'G/B', 'Am7', 'Fmaj7', 'C', 'G', 'F', 'G7'], parts: true }),
  'flat-ballad': makeScore({ title: 'Flat Ballad', bars: 16, tonic: 'Bb', progression: ['Bb', 'Gm7', 'Ebmaj7', 'F7sus4 F7'], seed: 2, intro: 2, parts: true }),
  // Long enough (about 2:40) that the sheet and the chart scroll a lot.
  'long-song': makeScore({ title: 'Long Song', bars: 64, pickup: 480, busy: true, seed: 11, progression: ['C', 'G/B', 'Am7', 'Fmaj7'] }),
};

async function mockBackend(page: Page) {
  const songs = Object.entries(SCORES).map(([id, sc]) => song(sc, id, sc.title));
  // Only the backend API (a glob like **/api/** would also catch the /src/api/ modules).
  await page.route((url) => url.pathname.startsWith('/api/'), async (route: Route) => {
    const url = new URL(route.request().url());
    const p = url.pathname.replace(/^\/api/, '');
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (p === '/health') return json({ ok: true, version: 'test' });
    if (p === '/system') {
      return json({ version: 'test', disk_free_bytes: 5e11, disk_total_bytes: 1e12, data_dir: '/data', models_dir: '/models', tools: {}, models: {} });
    }
    if (p === '/events') return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': ok\n\n' });
    if (p === '/songs') return json(songs);
    const m = /^\/songs\/([^/]+)(\/.*)?$/.exec(p);
    if (m) {
      const s = songs.find((x) => x.id === decodeURIComponent(m[1]));
      if (!s) return json({ detail: 'not found' }, 404);
      const rest = m[2] ?? '';
      if (rest === '') return json(s);
      if (rest === '/score') return json(SCORES[s.id]);
      if (rest.startsWith('/audio/')) return route.fulfill({ status: 200, contentType: 'audio/wav', body: wav(Math.ceil(s.duration_s)) });
      if (rest.startsWith('/export/chordpro')) return route.fulfill({ status: 200, contentType: 'text/plain', body: '{title: x}\n' });
      return json({ detail: 'not mocked' }, 404);
    }
    return json({ detail: 'not mocked' }, 404);
  });
}

async function openSong(page: Page, id: string, settings: Record<string, unknown> = {}) {
  await page.addInitScript(() => {
    try {
      localStorage.clear();
    } catch {
      /* ignore */
    }
  });
  await mockBackend(page);
  await page.goto('/');
  await page.waitForFunction(() => !!(window as unknown as { __overtone?: unknown }).__overtone);
  await page.evaluate(
    ([songId, patch]) => {
      const o = (window as unknown as { __overtone: Record<string, { getState(): Record<string, (...a: unknown[]) => unknown> }> }).__overtone;
      o.useUi.getState().setWorkspace('arrange');
      o.useInterpretation.getState().set(patch);
      o.useLibrary.getState().select(songId);
    },
    [id, settings] as const,
  );
  await page.waitForFunction(
    (songId) => {
      const o = (window as unknown as { __overtone: Record<string, { getState(): Record<string, unknown> }> }).__overtone;
      const scores = o.useLibrary.getState().scores as Record<string, unknown>;
      return !!scores[songId as string];
    },
    id,
  );
}

/** Wait until alphaTab has finished drawing exactly the notation the panel asked for. */
async function waitForSheet(page: Page) {
  const sheet = page.getByTestId('sheet-panel');
  await expect
    .poll(
      async () => {
        const req = await sheet.getAttribute('data-request-key');
        const done = await sheet.getAttribute('data-render-key');
        return !!req && req === done;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  await expect(sheet.locator('[data-testid=sheet-host] svg').first()).toBeVisible();
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

/** Wait until the engine has decoded the selected song (seek/play are ignored before that). */
async function waitForAudio(page: Page, songId: string) {
  await page.waitForFunction(
    (id) => {
      const s = (window as unknown as { __overtone: { engine: { getState(): { songId: string | null; loaded: boolean } } } }).__overtone.engine.getState();
      return s.songId === id && s.loaded;
    },
    songId,
    { timeout: 30_000 },
  );
}

async function engineTime(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __overtone: { engine: { getTime(): number } } }).__overtone.engine.getTime());
}

async function panelShot(page: Page, testId: string, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.getByTestId(testId).screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function setInterp(page: Page, patch: Record<string, unknown>) {
  await page.evaluate((p) => {
    const o = (window as unknown as { __overtone: { useInterpretation: { getState(): { set(x: object): void } } } }).__overtone;
    o.useInterpretation.getState().set(p);
  }, patch);
}

test.describe('sheet panels', () => {
  test('renders notation, moves the cursor while playing, seeks on click', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await openSong(page, 'river-song', { instrument: 'voice', level: 'medium' });
    await waitForSheet(page);
    await expect(page.getByTestId('sheet-label')).toContainText('Voice · Medium');
    await shot(page, '01-arrange-voice');

    const cursor = page.getByTestId('sheet-cursor');
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { seek(t: number): void } } }).__overtone.engine.seek(3));
    await expect(cursor).toBeVisible();
    const before = await cursor.evaluate((el) => (el as HTMLElement).style.transform);
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { play(): Promise<void> } } }).__overtone.engine.play());
    await page.waitForTimeout(1500);
    const after = await cursor.evaluate((el) => (el as HTMLElement).style.transform);
    expect(after).not.toBe(before);
    await shot(page, '02-playing');
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { pause(): void } } }).__overtone.engine.pause());

    // Clicking a beat seeks the engine to it: click inside the cursor's system, a bar further right.
    const t0 = await engineTime(page);
    const cbox = (await cursor.boundingBox())!;
    const host = (await page.getByTestId('sheet-host').boundingBox())!;
    const x = Math.min(host.x + host.width - 30, cbox.x + 140);
    await page.mouse.click(x, cbox.y + cbox.height * 0.55);
    await expect.poll(() => engineTime(page)).not.toBeCloseTo(t0, 1);
    expect(await engineTime(page)).toBeGreaterThan(t0);

    // The sheet header follows the song record (renames), not the title the score was built with.
    await page.evaluate(() => {
      const lib = (window as unknown as { __overtone: { useLibrary: { getState(): { songs: Record<string, Song> }; setState(p: object): void } } }).__overtone.useLibrary;
      const songs = lib.getState().songs;
      lib.setState({ songs: { ...songs, 'river-song': { ...songs['river-song'], title: 'River Song (live)' } } });
    });
    await waitForSheet(page);
    await expect(page.getByTestId('sheet-host').getByText('River Song (live)')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('switches instruments, levels and notation', async ({ page }) => {
    await openSong(page, 'flat-ballad', { instrument: 'guitar', level: 'easy', capo: 'auto' });
    await waitForSheet(page);
    await expect(page.getByTestId('sheet-label')).toContainText(/Guitar · Easy · Capo \d/);
    await shot(page, '03-guitar-easy');
    await page.evaluate(() => (window as unknown as { __overtone: { useInterpretation: { getState(): { set(p: object): void } } } }).__overtone.useInterpretation.getState().set({ level: 'medium', notation: 'both' }));
    await expect(page.getByTestId('sheet-label')).toContainText('Guitar · Medium');
    await waitForSheet(page);
    await shot(page, '04-guitar-medium');
    await page.evaluate(() => (window as unknown as { __overtone: { useInterpretation: { getState(): { set(p: object): void } } } }).__overtone.useInterpretation.getState().set({ instrument: 'piano', level: 'medium' }));
    await expect(page.getByTestId('sheet-label')).toContainText('Piano · Medium');
    await waitForSheet(page);
    await shot(page, '05-piano-medium');
  });

  test('chord chart: sections, chords over syllables, diagrams, highlight follows playback', async ({ page }) => {
    await openSong(page, 'flat-ballad', { instrument: 'guitar', level: 'easy', capo: 'auto' });
    const chart = page.getByTestId('chords-panel');
    await expect(chart.getByTestId('chart-row').first()).toBeVisible();
    await expect(chart.getByTestId('chart-info')).toContainText(/Capo \d/);
    await expect(chart.getByTestId('guitar-diagram').first()).toBeVisible();
    const diagrams = await chart.getByTestId('guitar-diagram').count();
    expect(diagrams).toBeGreaterThanOrEqual(3);
    await expect(chart.locator('.ot-chart-heading').first()).toHaveText(/intro/i);
    await panelShot(page, 'chords-panel', '06-chart-guitar');

    // Playback lights the current line and moves it along.
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { seek(t: number): void; play(): Promise<void> } } }).__overtone.engine.seek(9));
    await expect(chart.locator('.ot-chart-row.is-current')).toHaveCount(1);
    const first = await chart.locator('.ot-chart-row.is-current').getAttribute('data-row');
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { seek(t: number): void } } }).__overtone.engine.seek(20));
    await expect.poll(() => chart.locator('.ot-chart-row.is-current').getAttribute('data-row')).not.toBe(first);

    // Clicking a line seeks there.
    const row = chart.getByTestId('chart-row').nth(4);
    await row.click({ position: { x: 4, y: 4 } });
    await expect.poll(() => engineTime(page)).toBeGreaterThan(5);

    // Piano diagrams and font size.
    await setInterp(page, { instrument: 'piano', chartFontSize: 20 });
    await expect(chart.getByTestId('piano-diagram').first()).toBeVisible();
    await expect(chart.getByTestId('chart-font')).toContainText('20');
    await panelShot(page, 'chords-panel', '07-chart-piano');
  });

  test('interpretation panel drives the arrangement', async ({ page }) => {
    await openSong(page, 'river-song', { instrument: 'voice', level: 'medium', transpose: 0, linkAudio: true });
    const panel = page.getByTestId('interpretation-panel');
    await expect(panel.getByTestId('key-name')).toHaveText('C major');
    await panel.getByTestId('transpose-up').click();
    await panel.getByTestId('transpose-up').click();
    await expect(panel.getByTestId('key-name')).toHaveText('D major');
    // Linked: the engine transposes too.
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __overtone: { engine: { getState(): { transpose: number } } } }).__overtone.engine.getState().transpose))
      .toBe(2);
    await expect(page.getByTestId('sheet-label')).toContainText('D major');
    await panel.getByTestId('link-playback').click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __overtone: { engine: { getState(): { transpose: number } } } }).__overtone.engine.getState().transpose))
      .toBe(0);

    await panel.getByTestId('vocal-range').selectOption('Bass');
    await expect(panel.getByTestId('range-info')).toContainText('Melody');
    await panel.getByTestId('fit-range').click();
    await expect(panel.getByTestId('range-info')).toContainText('fits your range');
    await panelShot(page, 'interpretation-panel', '08-interp-voice');

    await panel.getByTestId('instrument-guitar').click();
    await expect(panel.getByTestId('capo-info')).toContainText(/Auto: (no capo|capo \d)/);
    await panel.getByTestId('capo').getByRole('radio', { name: '2' }).click();
    await expect(panel.getByTestId('capo-info')).toContainText('capo 2');
    await panel.getByTestId('level').getByRole('radio', { name: 'Easy' }).click();
    await waitForSheet(page);
    await expect(page.getByTestId('sheet-label')).toContainText('Guitar · Easy · Capo 2');
    await panelShot(page, 'interpretation-panel', '09-interp-guitar');
    await shot(page, '10-arrange-guitar');
  });

  test('real builder output: transcribed parts, 3/4 with a pickup', async ({ page }) => {
    await openSong(page, 'synth-waltz', { instrument: 'voice', level: 'medium', transpose: 0, capo: 'auto', vocalRange: null });
    await waitForSheet(page);
    await expect(page.getByTestId('sheet-label')).toContainText('D minor');
    const chart = page.getByTestId('chords-panel');
    await expect(chart.locator('.ot-chart-heading').first()).toHaveText(/verse 1/i);
    await shot(page, '30-waltz-voice');
    await setInterp(page, { instrument: 'piano', level: 'full' });
    await waitForSheet(page);
    await shot(page, '31-waltz-piano-full');
    await openSong(page, 'synth-pop', { instrument: 'guitar', level: 'full', notation: 'both', capo: 'auto' });
    await waitForSheet(page);
    await expect(page.getByTestId('sheet-label')).toContainText('Guitar · Full');
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { seek(t: number): void } } }).__overtone.engine.seek(33));
    await page.waitForTimeout(300);
    await shot(page, '32-pop-guitar-full');
  });

  test('horizontal layout: the cursor stays visible while the sheet scrolls', async ({ page }) => {
    await openSong(page, 'long-song', { instrument: 'voice', level: 'medium', sheetLayout: 'horizontal', follow: true });
    await waitForSheet(page);
    await waitForAudio(page, 'long-song');
    const cursor = page.getByTestId('sheet-cursor');
    // Far beyond the first screen of a one-line layout.
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { seek(t: number): void; play(): Promise<void> } } }).__overtone.engine.seek(60));
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { play(): Promise<void> } } }).__overtone.engine.play());
    await expect.poll(() => page.getByTestId('sheet-scroll').evaluate((el) => el.scrollLeft)).toBeGreaterThan(1000);
    await expect(cursor).toBeInViewport();
    await expect(page.getByTestId('sheet-bar-highlight')).toBeInViewport();
    await shot(page, '11-horizontal-playing');
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { pause(): void } } }).__overtone.engine.pause());
  });

  test('a seek while paused brings the sheet cursor and the current chart line into view', async ({ page }) => {
    await openSong(page, 'long-song', { instrument: 'guitar', level: 'easy', sheetLayout: 'page', follow: true, chartFontSize: 22 });
    await waitForSheet(page);
    await waitForAudio(page, 'long-song');
    const chart = page.getByTestId('chords-panel');
    await expect(chart.getByTestId('chart-row').first()).toBeVisible();
    // Near the end of the song, from the transport (not by clicking either panel).
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { seek(t: number): void } } }).__overtone.engine.seek(140));
    await expect(page.getByTestId('sheet-cursor')).toBeInViewport();
    await expect(chart.locator('.ot-chart-row.is-current')).toBeInViewport({ ratio: 0.99 });
    await shot(page, '12-seek-paused');
  });

  test('the current chart line stays in view during playback', async ({ page }) => {
    // Guitar: the diagram strip sits above the chart body, which used to skew the follow maths.
    await openSong(page, 'long-song', { instrument: 'guitar', level: 'easy', follow: true, chartFontSize: 24 });
    const chart = page.getByTestId('chords-panel');
    await expect(chart.getByTestId('chord-strip')).toBeVisible();
    await waitForAudio(page, 'long-song');
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { seek(t: number): void } } }).__overtone.engine.seek(30));
    const current = chart.locator('.ot-chart-row.is-current');
    await expect(current).toHaveCount(1);
    const first = await current.getAttribute('data-row');
    // Park the next line just below the fold (20 px of it showing), as if the reader had scrolled.
    await chart.getByTestId('chart-body').evaluate((body, key) => {
      const rows = [...body.querySelectorAll<HTMLElement>('[data-row]')];
      const next = rows[rows.findIndex((r) => r.dataset.row === key) + 1];
      const top = next.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
      body.scrollTop = top - body.clientHeight + 20;
    }, first);
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { play(): Promise<void> } } }).__overtone.engine.play());
    // When playback reaches it, that line (not a later one) scrolls fully into view within a moment.
    await expect.poll(() => current.getAttribute('data-row'), { timeout: 20_000 }).not.toBe(first);
    const second = await current.getAttribute('data-row');
    await expect(current).toBeInViewport({ ratio: 0.99, timeout: 2000 });
    expect(await current.getAttribute('data-row')).toBe(second);
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { pause(): void } } }).__overtone.engine.pause());
  });

  test('screenshot gallery (only with SHEET_SHOTS)', async ({ page }) => {
    test.skip(!SHOTS, 'set SHEET_SHOTS=<dir> to capture the gallery');
    await openSong(page, 'river-song', { instrument: 'piano', level: 'full', sheetLayout: 'page', sheetZoom: 1 });
    // Give the sheet the whole centre area: the default workspace with the Sheet tab in front.
    await page.evaluate(() => {
      const o = (window as unknown as { __overtone: { useUi: { getState(): { setWorkspace(w: string): void; focusPanel(p: string): void } } } }).__overtone;
      o.useUi.getState().setWorkspace('default');
      o.useUi.getState().focusPanel('sheet');
    });
    await waitForSheet(page);
    await shot(page, '20-default-piano-full');
    await setInterp(page, { instrument: 'bass', level: 'medium', notation: 'both' });
    await waitForSheet(page);
    await shot(page, '21-bass-medium');
    await setInterp(page, { instrument: 'guitar', level: 'medium', capo: 'auto', notation: 'both' });
    await waitForSheet(page);
    await page.evaluate(() => (window as unknown as { __overtone: { engine: { seek(t: number): void } } }).__overtone.engine.seek(14));
    await page.waitForTimeout(200);
    await shot(page, '22-guitar-medium-cursor');
    await setInterp(page, { sheetLayout: 'horizontal', sheetZoom: 0.9 });
    await waitForSheet(page);
    await page.waitForTimeout(400);
    await shot(page, '23-horizontal');
    await setInterp(page, { sheetLayout: 'page', instrument: 'voice', level: 'easy', sheetZoom: 1.3 });
    await waitForSheet(page);
    await page.waitForTimeout(400);
    await shot(page, '24-voice-easy-zoom');
    // A low voice reads from a treble-8vb clef (written an octave above sounding).
    await setInterp(page, { instrument: 'voice', level: 'medium', sheetZoom: 1.2, vocalRange: { label: 'Tenor', low: 48, high: 69 } });
    await waitForSheet(page);
    await page.waitForTimeout(300);
    await shot(page, '26-tenor-treble8vb');
    // Responsive: a narrow window re-flows the page layout.
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.waitForTimeout(1500);
    await shot(page, '25-narrow');
  });
});
