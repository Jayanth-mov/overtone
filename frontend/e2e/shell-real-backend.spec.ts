/**
 * The shell against a real Overtone backend (no mocks): import → pipeline →
 * open → quick fix → markers → export, plus reopening a song that finished
 * processing while another song was open. Every song it imports is deleted again.
 *
 * Skipped unless SHELL_REAL_BACKEND=1. Needs a backend that serves this build. The
 * backend's fake tools (backend/tests/fake_tools) make the pipeline take seconds:
 *
 *   . scripts/env.sh
 *   (cd frontend && npx vite build --outDir ../.cache/build-shell)
 *   OVERTONE_DATA_DIR="$PWD/.cache/shell-e2e/data" OVERTONE_MODELS_DIR="$PWD/.cache/shell-e2e/models" \
 *   OVERTONE_CACHE_DIR="$PWD/.cache/shell-e2e/cache" OVERTONE_FRONTEND_DIST="$PWD/.cache/build-shell" \
 *   OVERTONE_TOOLS_DIR="$PWD/backend/tests/fake_tools" OVERTONE_TOOL_LAUNCHER=python OVERTONE_MLRUN=none \
 *   uv run --project backend python -m overtone --port 5181 &
 *   cd frontend && SHELL_REAL_BACKEND=1 OVERTONE_URL=http://127.0.0.1:5181 npx playwright test e2e/shell-real-backend.spec.ts
 *
 * With the real ML tools the same test works, only slower (raise SHELL_PIPELINE_TIMEOUT_S).
 */
import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';

const PIPELINE_TIMEOUT = Number(process.env.SHELL_PIPELINE_TIMEOUT_S ?? 180) * 1000;

test.skip(!process.env.SHELL_REAL_BACKEND, 'set SHELL_REAL_BACKEND=1 and OVERTONE_URL to a running backend');
test.setTimeout(PIPELINE_TIMEOUT * 2 + 120_000);

type Lib = { selectedId: string | null; songs: Record<string, { status: string; title: string }>; scores: Record<string, unknown> };
const lib = (page: Page) => page.evaluate(() => (window as any).__overtone.useLibrary.getState() as Lib);
const panelTab = (page: Page, panel: string) => page.locator(`.ot-tab[data-panel="${panel}"][data-location="header"]`);

/** Import a file with the toolbar's file picker; returns the new song's id (it gets opened). */
async function importFile(page: Page, file: string, known: string[]): Promise<string> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('toolbar-import').click();
  await (await chooser).setFiles(file);
  await expect.poll(async () => (await lib(page)).selectedId, { timeout: 60_000 }).not.toBeNull();
  await expect.poll(async () => { const id = (await lib(page)).selectedId; return id && !known.includes(id) ? id : null; }, { timeout: 60_000 }).not.toBeNull();
  return (await lib(page)).selectedId!;
}

test('import, analyse, open, fix, export and delete against the real backend', async ({ page }) => {
  const fixtures = path.resolve(test.info().config.rootDir, '..', '..', 'fixtures');
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  const mutations: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/songs/') && r.method() !== 'GET') mutations.push(`${r.method()} ${u.pathname} ${r.postData() ?? ''}`);
  });

  await page.goto('/');
  await expect(page.getByTestId('status-connection')).toContainText('Connected', { timeout: 30_000 });
  const before = (await lib(page)).songs;
  const created: string[] = [];
  try {
    // ---- Import → the pipeline runs → the song is ready ------------------------------
    const waltz = await importFile(page, path.join(fixtures, 'synth_waltz', 'mix.flac'), Object.keys(before));
    created.push(waltz);
    await expect.poll(async () => (await lib(page)).songs[waltz]?.status, { timeout: PIPELINE_TIMEOUT }).toBe('ready');
    await expect(page.getByTestId('files-panel').locator(`tr[data-song-id="${waltz}"]`)).toContainText('Ready');
    await expect(page.getByTestId('history-panel')).toContainText('8 of 8 steps done');
    await expect(page.getByTestId('status-state')).toHaveText(/Stopped|Ready/, { timeout: 30_000 });

    // ---- Properties: the score's facts, and a quick fix that rebuilds the score once ----
    await panelTab(page, 'properties').click();
    const props = page.getByTestId('properties-panel');
    await expect(props).toContainText('BPM');
    const bpm = async () => Number((await props.locator('.ot-fix-value').first().textContent())?.replace(/[^\d.]/g, ''));
    const tempo = await bpm();
    expect(tempo).toBeGreaterThan(20);
    await page.evaluate((id) => {
      const w = window as any;
      w.__statusTrail = [];
      w.__overtone.useLibrary.subscribe((s: Lib) => {
        const st = s.songs[id]?.status;
        if (st && w.__statusTrail.at(-1) !== st) w.__statusTrail.push(st);
      });
    }, waltz);
    mutations.length = 0;
    await props.getByRole('button', { name: '½×' }).click();
    await expect.poll(bpm).toBeCloseTo(tempo / 2, 0);
    expect(mutations).toEqual([`PATCH /api/songs/${waltz} {"overrides":{"tempo_multiplier":0.5}}`]);
    // The PATCH rebuilt the score in place: the song never went back to queued/processing.
    expect(await page.evaluate(() => (window as any).__statusTrail)).not.toContain('processing');
    await props.getByRole('button', { name: 'Reset' }).click();
    await expect.poll(bpm).toBeCloseTo(tempo, 0);

    // ---- The Sheet tab (a background tab until now) shows the notation; the page never scrolls ----
    // The Sheet is taken off the page while in the background (no `always` renderer):
    // it must draw the score it received there as soon as its tab is shown.
    const sheet = page.getByTestId('sheet-panel');
    const sheetDrawn = () =>
      sheet.evaluate((el) => (el.dataset.requestKey && el.dataset.requestKey === el.dataset.renderKey ? el.dataset.renderKey : null));
    await panelTab(page, 'sheet').click();
    await expect
      .poll(() => page.locator('.ot-dock-content[data-panel="sheet"] .at-surface > *').count(), { timeout: 30_000 })
      .toBeGreaterThan(0);
    await expect.poll(sheetDrawn, { timeout: 30_000 }).not.toBeNull();
    const drawnFirst = await sheetDrawn();
    expect(await page.evaluate(() => [document.scrollingElement!.scrollTop, document.scrollingElement!.scrollLeft])).toEqual([0, 0]);
    // A score rebuilt while the Sheet is hidden again is drawn when its tab comes back.
    await panelTab(page, 'editor').click();
    await props.getByRole('button', { name: '2×' }).click();
    await expect.poll(bpm).toBeCloseTo(tempo * 2, 0);
    await panelTab(page, 'sheet').click();
    await expect.poll(async () => { const k = await sheetDrawn(); return k !== null && k !== drawnFirst; }, { timeout: 30_000 }).toBe(true);
    expect(await page.evaluate(() => [document.scrollingElement!.scrollTop, document.scrollingElement!.scrollLeft])).toEqual([0, 0]);
    await panelTab(page, 'editor').click();
    await props.getByRole('button', { name: 'Reset' }).click();
    await expect.poll(bpm).toBeCloseTo(tempo, 0);

    // ---- Markers: sections from the score; clicking one seeks the audio ------------------
    await panelTab(page, 'markers').click();
    const firstSection = page.getByTestId('markers-panel').locator('tr.is-section').first();
    await expect(firstSection).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as any).__overtone.engine.getState().loaded), { timeout: 30_000 }).toBe(true);
    await page.getByTestId('markers-panel').locator('tr.is-section').last().click();
    expect(await page.evaluate(() => (window as any).__overtone.engine.getTime())).toBeGreaterThan(1);

    // ---- A song that finishes while another one is open shows its score when reopened ----
    const pop = await importFile(page, path.join(fixtures, 'synth_pop', 'mix.flac'), [...Object.keys(before), waltz]);
    created.push(pop);
    await page.getByTestId('files-panel').locator(`tr[data-song-id="${waltz}"]`).click(); // switch away at once
    await expect.poll(async () => (await lib(page)).songs[pop]?.status, { timeout: PIPELINE_TIMEOUT }).toBe('ready');
    await page.getByTestId('files-panel').locator(`tr[data-song-id="${pop}"]`).click();
    await expect.poll(async () => !!(await lib(page)).scores[pop], { timeout: 30_000 }).toBe(true);
    await expect(page.getByTestId('markers-panel').locator('tr.is-section').first()).toBeVisible();

    // ---- Export ----------------------------------------------------------------------------
    const download = page.waitForEvent('download');
    await page.locator('.ot-menubar-item[data-menu="file"]').click();
    await page.getByRole('menuitem', { name: /Export/ }).hover();
    await page.getByRole('menuitem', { name: 'MIDI File…' }).click();
    expect((await download).suggestedFilename()).toMatch(/\.mid$/);

    // ---- Delete through the Files context menu ------------------------------------------------
    await page.getByTestId('files-panel').locator(`tr[data-song-id="${pop}"]`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete…' }).click();
    await page.getByTestId('confirm-dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByTestId('files-panel').locator(`tr[data-song-id="${pop}"]`)).toHaveCount(0);
    created.splice(created.indexOf(pop), 1);
    expect(errors).toEqual([]);
  } finally {
    for (const id of created) await page.request.delete(`/api/songs/${encodeURIComponent(id)}`).catch(() => {});
  }
});
