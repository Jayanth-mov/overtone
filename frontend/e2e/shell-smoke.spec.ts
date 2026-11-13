/**
 * Shell smoke test: the workspace chrome against a fully mocked backend.
 *
 * Run against any server that serves the frontend (no backend needed):
 *   OVERTONE_URL=http://127.0.0.1:5181 npx playwright test e2e/shell-smoke.spec.ts
 * Set SHELL_SHOTS=<dir> to also save 1600×1000 screenshots of the main states.
 */
import { expect, test, type Page, type Route } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Score, Song } from '../src/score/types';
import { demoLibrary, makeSong, makeSystemInfo, processingStages } from '../src/shell/testing/fixtures';

const SHOTS = process.env.SHELL_SHOTS ?? '';

interface Call {
  method: string;
  path: string;
  body: string | null;
}

interface MockBackend {
  songs: Song[];
  scores: Record<string, Score>;
  offline: boolean;
  uploadError: string | null;
  calls: Call[];
}

function newBackend(opts: { empty?: boolean } = {}): MockBackend {
  const lib = demoLibrary();
  return {
    songs: opts.empty ? [] : lib.songs,
    scores: opts.empty ? {} : lib.scores,
    offline: false,
    uploadError: null,
    calls: [],
  };
}

// ---- synthetic media so the editor/engine (other modules) have something to show ----

let wavCache: Buffer | null = null;
/** 8 kHz mono 16-bit WAV with a music-like pulsing tone. */
function syntheticWav(seconds: number): Buffer {
  if (wavCache) return wavCache;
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
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const beat = (t * 1.6) % 1;
    const env = 0.25 + 0.6 * Math.exp(-beat * 5) * (0.6 + 0.4 * Math.sin(t * 0.21));
    const s = env * (0.6 * Math.sin(2 * Math.PI * 220 * t) + 0.3 * Math.sin(2 * Math.PI * 330 * t));
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(s * 20000))), 44 + i * 2);
  }
  wavCache = buf;
  return buf;
}

/** Peaks payload in the API's shape: int8 min/max per bin per channel, base64. */
function syntheticPeaks(duration: number) {
  const sampleRate = 44100;
  const samplesPerBin = 1024;
  const bins = Math.ceil((duration * sampleRate) / samplesPerBin);
  const channels = 2;
  const data = Buffer.alloc(bins * channels * 2);
  for (let b = 0; b < bins; b++) {
    const t = (b * samplesPerBin) / sampleRate;
    const beat = (t * 1.6) % 1;
    const section = 0.55 + 0.35 * Math.sin(t / 9);
    for (let c = 0; c < channels; c++) {
      const jitter = 0.75 + 0.25 * Math.sin(b * 12.9898 + c * 78.233);
      const amp = Math.min(1, section * (0.35 + 0.65 * Math.exp(-beat * 4)) * jitter);
      const v = Math.round(amp * 120);
      data.writeInt8(-v, (b * channels + c) * 2);
      data.writeInt8(v, (b * channels + c) * 2 + 1);
    }
  }
  return { sample_rate: sampleRate, samples_per_bin: samplesPerBin, channels, length: bins, data: data.toString('base64') };
}

async function installMocks(page: Page, backend: MockBackend) {
  // A fake EventSource that opens instantly and stays open; tests push events with window.__sse.emit().
  await page.addInitScript(() => {
    type Listener = ((e: unknown) => void) | null;
    const w = window as unknown as {
      __sseList: FakeEventSource[];
      __sse: { emit(data: unknown): void; failAll(): void };
      EventSource: unknown;
    };
    class FakeEventSource {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;
      readyState = 0;
      onopen: Listener = null;
      onmessage: Listener = null;
      onerror: Listener = null;
      constructor(public url: string) {
        (w.__sseList ||= []).push(this);
        // Like a real stream through the dev proxy: it only opens when the backend answers.
        fetch('/api/health')
          .then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            if (this.readyState === 2) return;
            this.readyState = 1;
            this.onopen?.(new Event('open'));
          })
          .catch(() => {
            this.readyState = 2;
            this.onerror?.(new Event('error'));
          });
      }
      close() {
        this.readyState = 2;
      }
      addEventListener() {}
      removeEventListener() {}
    }
    w.EventSource = FakeEventSource;
    w.__sse = {
      emit(data: unknown) {
        for (const es of w.__sseList ?? []) if (es.readyState === 1) es.onmessage?.({ data: JSON.stringify(data) });
      },
      failAll() {
        for (const es of w.__sseList ?? []) {
          es.readyState = 2;
          es.onerror?.(new Event('error'));
        }
      },
    };
  });

  // Only the backend API (/api/...), never source modules such as /src/api/client.ts.
  await page.route((url) => url.pathname.startsWith('/api/'), async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname.replace(/^\/api/, '');
    const method = req.method();
    backend.calls.push({ method, path: p, body: method === 'POST' && p === '/songs' ? null : req.postData() });
    if (backend.offline) return route.fulfill({ status: 502, body: 'Bad Gateway' });
    const json = (data: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    const find = (id: string) => backend.songs.find((s) => s.id === decodeURIComponent(id));

    if (p === '/health') return json({ ok: true, version: '0.1.0' });
    if (p === '/system') return json(makeSystemInfo());
    if (p === '/songs' && method === 'GET') return json(backend.songs);
    if (p === '/songs' && method === 'POST') {
      await new Promise((r) => setTimeout(r, 400));
      if (backend.uploadError) return json({ detail: backend.uploadError }, 500);
      const song = makeSong({
        id: `upload-${backend.songs.length}`,
        title: 'Uploaded Song',
        filename: 'uploaded.wav',
        created_at: new Date().toISOString(),
        status: 'processing',
        stages: processingStages('ingest', 0.1, 'Decoding'),
        stems: [],
        has_score: false,
      });
      backend.songs.unshift(song);
      return json(song);
    }
    let m = /^\/songs\/([^/]+)$/.exec(p);
    if (m) {
      const song = find(m[1]);
      if (!song) return json({ detail: 'Song not found' }, 404);
      if (method === 'GET') return json(song);
      if (method === 'DELETE') {
        backend.songs = backend.songs.filter((s) => s !== song);
        return route.fulfill({ status: 204 });
      }
      if (method === 'PATCH') {
        // Like the real backend: merge only the fields sent (also inside overrides and
        // options), and rebuild the score when the title or overrides change.
        const patch = JSON.parse(req.postData() ?? '{}') as {
          title?: string;
          artist?: string | null;
          options?: Partial<Song['options']>;
          overrides?: Partial<Song['overrides']>;
        };
        if (patch.title) song.title = patch.title;
        if ('artist' in patch) song.artist = patch.artist || null;
        if (patch.options) song.options = { ...song.options, ...patch.options };
        if (patch.overrides) song.overrides = { ...song.overrides, ...patch.overrides };
        if ((patch.title || patch.overrides) && song.has_score) {
          const now = new Date().toISOString();
          song.stages = { ...song.stages, score: { ...song.stages.score, status: 'done', started_at: now, finished_at: now } };
          const score = backend.scores[song.id];
          if (score && patch.overrides?.tempo_multiplier) {
            backend.scores[song.id] = { ...score, tempo_bpm: score.tempo_bpm * patch.overrides.tempo_multiplier };
          }
        }
        return json(song);
      }
    }
    m = /^\/songs\/([^/]+)\/(process|cancel)$/.exec(p);
    if (m) {
      const song = find(m[1]);
      if (!song) return json({ detail: 'Song not found' }, 404);
      if (m[2] === 'process') song.status = 'processing';
      else song.status = 'error';
      return json(song);
    }
    m = /^\/songs\/([^/]+)\/score$/.exec(p);
    if (m) {
      const score = backend.scores[decodeURIComponent(m[1])];
      return score ? json(score) : json({ detail: 'No score yet' }, 404);
    }
    m = /^\/songs\/([^/]+)\/export\/(midi|musicxml|chordpro)$/.exec(p);
    if (m) {
      return route.fulfill({
        status: 200,
        contentType: 'application/octet-stream',
        headers: { 'Content-Disposition': `attachment; filename="golden-hour.${m[2] === 'midi' ? 'mid' : m[2]}"` },
        body: 'MThd',
      });
    }
    m = /^\/songs\/([^/]+)\/peaks\/([^/]+)$/.exec(p);
    if (m) {
      const song = find(m[1]);
      return song ? json(syntheticPeaks(song.duration_s)) : json({ detail: 'not found' }, 404);
    }
    m = /^\/songs\/([^/]+)\/audio\//.exec(p);
    if (m) {
      const song = find(m[1]);
      if (!song) return json({ detail: 'not found' }, 404);
      return route.fulfill({ status: 200, contentType: 'audio/wav', body: syntheticWav(song.duration_s) });
    }
    return json({ detail: `not mocked: ${method} ${p}` }, 404);
  });
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), animations: 'disabled' });
}

async function openApp(page: Page, backend: MockBackend, errors: string[]) {
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  // SHELL_CONSOLE=1 prints browser warnings/errors (useful when changing the shell).
  if (process.env.SHELL_CONSOLE) {
    page.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') console.log(`[browser ${m.type()}] ${m.text().slice(0, 300)}`);
    });
  }
  await installMocks(page, backend);
  await page.goto('/');
  await expect(page.getByRole('menubar', { name: 'Main menu' })).toBeVisible();
  await expect(page.locator('.dv-groupview').first()).toBeVisible();
}

const panelTab = (page: Page, panel: string) => page.locator(`.ot-tab[data-panel="${panel}"][data-location="header"]`);

test.describe('shell', () => {
  test('workspace, library, panels, menus, palette and dialogs', async ({ page }) => {
    const errors: string[] = [];
    const backend = newBackend();
    await openApp(page, backend, errors);

    // Chrome: menu bar, toolbar, every default panel tab, status bar with free space.
    for (const label of ['Overtone', 'File', 'Edit', 'View', 'Transport', 'Window', 'Help']) {
      await expect(page.locator('.ot-menubar-item', { hasText: label }).first()).toBeVisible();
    }
    for (const p of ['files', 'properties', 'markers', 'playbackFx', 'history', 'editor', 'mixer', 'sheet', 'chords', 'practice', 'interpretation', 'levels', 'selection']) {
      await expect(panelTab(page, p)).toHaveCount(1);
    }
    await expect(page.getByTestId('status-free')).toContainText('412.4 GB free');
    await expect(page.getByTestId('status-connection')).toContainText('Connected');

    // Files lists the library with statuses.
    const files = page.getByTestId('files-panel');
    await expect(files.locator('tbody tr')).toHaveCount(4);
    await expect(files).toContainText('Golden Hour');
    await expect(files).toContainText('Failed: Lyrics');

    // Selecting a row opens the song.
    await files.locator('tr', { hasText: 'Golden Hour' }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__overtone.useLibrary.getState().selectedId)).toBe('golden-hour-3f2a');
    await expect(page.getByTestId('statusbar')).toContainText('44100 Hz • 16-bit • Stereo');
    await expect(page.getByTestId('statusbar')).toContainText('2:08.790');
    await expect(page.locator('.ot-menubar-title')).toContainText('Golden Hour');
    await shot(page, '01-default');

    // Properties: score facts and a quick fix (½× tempo → PATCH of just that field; the
    // backend rebuilds the score, which is refetched; no extra /process rebuild).
    await panelTab(page, 'properties').click();
    const props = page.getByTestId('properties-panel');
    await expect(props).toContainText('96.0 BPM');
    await expect(props).toContainText('C major');
    await props.getByRole('button', { name: '½×' }).click();
    await expect
      .poll(() => backend.calls.find((c) => c.method === 'PATCH')?.body)
      .toBe(JSON.stringify({ overrides: { tempo_multiplier: 0.5 } }));
    await expect(props).toContainText('48.0 BPM');
    await expect(props.getByTestId('quickfix-note')).toContainText('Quick fixes are applied');
    expect(backend.calls.some((c) => c.path.endsWith('/process'))).toBe(false);

    // Rename through the inline title field.
    const title = props.getByRole('textbox', { name: 'Title' });
    await title.fill('Golden Hour (live)');
    await title.press('Enter');
    await expect.poll(() => backend.calls.some((c) => c.method === 'PATCH' && c.body?.includes('Golden Hour (live)'))).toBe(true);
    await expect(files).toContainText('Golden Hour (live)');

    // Markers: clicking a section seeks the engine.
    await panelTab(page, 'markers').click();
    const markers = page.getByTestId('markers-panel');
    await expect(markers).toContainText('Chorus');
    const chorus = markers.locator('tr.is-section', { hasText: 'Chorus' }).first();
    await chorus.click();
    const t = await page.evaluate(() => (window as any).__overtone.engine.getTime());
    expect(t).toBeGreaterThan(20);
    // While playing, the current section and chord are highlighted and the status bar says so.
    await expect.poll(() => page.evaluate(() => (window as any).__overtone.engine.getState().loaded)).toBe(true);
    await page.evaluate(() => (window as any).__overtone.engine.play());
    await expect(markers.locator('tr.is-current.is-section')).toHaveCount(1);
    await expect(markers.locator('tr.is-current.is-chord')).toHaveCount(1);
    await expect(page.getByTestId('status-state')).toContainText('Playing');
    await shot(page, '02-markers');
    await page.evaluate(() => (window as any).__overtone.engine.pause());
    await expect(markers.locator('tr.is-current')).toHaveCount(0);

    // Selection/View: type a selection start and end.
    const sel = page.getByTestId('selection-panel');
    await page.evaluate(() => (window as any).__overtone.useView.getState().setSelection({ start: 10, end: 20 }));
    await sel.locator('[data-field="selStart"]').click();
    await sel.getByRole('textbox', { name: 'Selection start' }).fill('0:12.5');
    await sel.getByRole('textbox', { name: 'Selection start' }).press('Enter');
    await expect
      .poll(() => page.evaluate(() => (window as any).__overtone.useView.getState().selection))
      .toEqual({ start: 12.5, end: 20 });
    await sel.locator('[data-field="selDur"]').click();
    await sel.getByRole('textbox', { name: 'Selection duration' }).fill('0:05');
    await sel.getByRole('textbox', { name: 'Selection duration' }).press('Enter');
    await expect
      .poll(() => page.evaluate(() => (window as any).__overtone.useView.getState().selection))
      .toEqual({ start: 12.5, end: 17.5 });

    // View ▸ Time Display ▸ Bars and Beats switches every time readout to bar.beat.tick.
    await page.locator('.ot-menubar-item[data-menu="view"]').click();
    await page.getByRole('menuitem', { name: 'Time Display' }).hover();
    await page.getByRole('menuitemcheckbox', { name: 'Bars and Beats' }).click();
    await expect(sel.locator('[data-field="selStart"]')).toHaveText(/^\d+\.\d\.\d{3}$/);
    await expect(markers.locator('tr.is-section').first().locator('td').nth(1)).toHaveText('1.1.000');
    // Typing bars moves the selection start onto bar 5, beat 1 (96 BPM, first beat at 0.35 s).
    await sel.locator('[data-field="selStart"]').click();
    await sel.getByRole('textbox', { name: 'Selection start' }).fill('5.1');
    await sel.getByRole('textbox', { name: 'Selection start' }).press('Enter');
    await expect
      .poll(() => page.evaluate(() => (window as any).__overtone.useView.getState().selection.start))
      .toBeCloseTo(0.35 + 16 * 0.625, 3);
    await shot(page, '02b-bars-format');
    await page.evaluate(() => (window as any).__overtone.useView.getState().setTimeFormat('time'));

    // History of the processing song shows the running stage.
    await files.locator('tr', { hasText: 'Night Drive' }).click();
    const history = page.getByTestId('history-panel');
    await expect(history).toContainText('Stem separation');
    await expect(history).toContainText('Separating (chunk 12/28)');
    // Live progress over the event stream.
    await page.evaluate(() => {
      const lib = (window as any).__overtone.useLibrary.getState();
      const song = lib.songs['night-drive-a771'];
      (window as any).__sse.emit({
        type: 'stage',
        song_id: song.id,
        stage: 'separate',
        state: { ...song.stages.separate, progress: 0.8, message: 'Separating (chunk 23/28)' },
      });
    });
    await expect(history).toContainText('Separating (chunk 23/28)');
    await shot(page, '03-processing');

    // Menus are generated from the registry; File ▸ Export ▸ … exists.
    await page.locator('.ot-menubar-item[data-menu="file"]').click();
    const menu = page.getByRole('menu', { name: 'File' });
    await expect(menu).toContainText('Import…');
    await expect(menu).toContainText('Export');
    await expect(menu).toContainText('Delete Song…');
    await menu.getByRole('menuitem', { name: /Export/ }).hover();
    await expect(page.getByRole('menuitem', { name: /MusicXML/ })).toBeVisible();
    await shot(page, '04-file-menu');
    // → on a submenu item opens it; elsewhere ← / → walk the menu bar.
    await page.keyboard.press('Escape');
    await page.locator('.ot-menubar-item[data-menu="file"]').click();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('menu', { name: 'Edit' })).toBeVisible();
    await page.keyboard.press('ArrowRight');
    const viewMenu = page.getByRole('menu', { name: 'View' });
    await expect(viewMenu).toContainText('Waveform Editor');
    await expect(viewMenu).toContainText('Time Display');
    await shot(page, '04b-view-menu');
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('menu', { name: 'Transport' })).toBeVisible();
    await shot(page, '04c-transport-menu');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);

    // Context menu on a Files row: it targets that row, outlined, without opening the song.
    const openSong = () => page.evaluate(() => (window as any).__overtone.useLibrary.getState().selectedId);
    await files.locator('tr', { hasText: 'Paper Boats' }).click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Re-run Analysis…' })).toBeVisible();
    await expect(files.locator('tr.is-context')).toContainText('Paper Boats');
    expect(await openSong()).toBe('night-drive-a771');
    await shot(page, '04d-files-context');
    await page.keyboard.press('Escape');
    await expect(files.locator('tr.is-context')).toHaveCount(0);
    await files.locator('tr', { hasText: 'Night Drive' }).click();

    // Edit ▸ Rename Song… puts the cursor in the title field of Properties.
    await page.locator('.ot-menubar-item[data-menu="edit"]').click();
    await page.getByRole('menuitem', { name: 'Rename Song…' }).click();
    await expect(page.getByTestId('properties-panel').getByRole('textbox', { name: 'Title' })).toBeFocused();
    await page.keyboard.press('Escape');

    // Window ▸ Workspace ▸ Practice switches layouts; Practice and Sheet become visible.
    await page.locator('.ot-menubar-item[data-menu="window"]').click();
    await page.getByRole('menuitem', { name: 'Workspace' }).hover();
    // The submenu (level 1); the Window menu itself also lists a "Practice" panel.
    await page.locator('.ot-menu[data-level="1"]').getByRole('menuitemcheckbox', { name: 'Practice' }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__overtone.useUi.getState().workspace)).toBe('practice');
    await expect(page.locator('.ot-dock-content[data-panel="practice"]')).toBeVisible();
    await expect(page.locator('.ot-dock-content[data-panel="sheet"]')).toBeVisible();
    await shot(page, '05-practice');

    // Arrange via the toolbar switcher; Sheet and Chords side by side.
    await page.locator('.ot-ws-btn[data-workspace="arrange"]').click();
    await expect(page.locator('.ot-dock-content[data-panel="chords"]')).toBeVisible();
    await expect(page.locator('.ot-dock-content[data-panel="sheet"]')).toBeVisible();
    await shot(page, '06-arrange');
    await page.locator('.ot-ws-btn[data-workspace="default"]').click();
    await expect(page.locator('.ot-dock-content[data-panel="editor"]')).toBeVisible();

    // Closing a panel and reopening it from the Window menu.
    await panelTab(page, 'history').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Close Panel' }).click();
    await expect(panelTab(page, 'history')).toHaveCount(0);
    await page.locator('.ot-menubar-item[data-menu="window"]').click();
    await page.getByRole('menuitemcheckbox', { name: 'History' }).click();
    await expect(panelTab(page, 'history')).toHaveCount(1);

    // Command palette: fuzzy search and run "About".
    await page.keyboard.press('ControlOrMeta+k');
    const search = page.getByRole('combobox', { name: 'Search commands' });
    await expect(search).toBeFocused();
    await search.fill('abt');
    await expect(page.locator('.ot-palette-item').first()).toContainText('About Overtone');
    await shot(page, '07-palette');
    await search.press('Enter');
    await expect(page.getByTestId('about-dialog')).toBeVisible();
    await shot(page, '08-about');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('about-dialog')).toHaveCount(0);

    // Keyboard shortcuts dialog lists registered commands.
    await page.locator('body').press('?');
    const shortcuts = page.getByTestId('shortcuts-dialog');
    await expect(shortcuts).toBeVisible();
    await expect(shortcuts).toContainText('Import…');
    await expect(shortcuts).toContainText('Show Editor Panel');
    await shot(page, '08b-shortcuts');
    await page.keyboard.press('Escape');

    // Preferences persist.
    await page.locator('body').press('ControlOrMeta+,');
    const prefs = page.getByTestId('preferences-dialog');
    await expect(prefs).toBeVisible();
    await prefs.getByText('Fast: four stems').click();
    await prefs.getByLabel('Lyrics language').selectOption('es');
    await shot(page, '09-preferences');
    await prefs.getByRole('button', { name: 'OK' }).click();
    expect(await page.evaluate(() => (window as any).__overtone.useUi.getState().prefs)).toEqual({ quality: 'fast', language: 'es' });

    // Number keys switch center tabs (spec §7.4).
    await page.locator('body').press('3');
    await expect(page.locator('.ot-dock-content[data-panel="sheet"]')).toBeVisible();
    await page.locator('body').press('1');
    await expect(page.locator('.ot-dock-content[data-panel="editor"]')).toBeVisible();

    expect(errors).toEqual([]);
  });

  test('the Sheet tab of the Default workspace shows notation when it is first opened', async ({ page }) => {
    // The Sheet mounts as a background tab, taken off the page (0 px wide): its notation
    // must render once the tab is shown, and the page must not move.
    const errors: string[] = [];
    await openApp(page, newBackend(), errors);
    await page.getByTestId('files-panel').locator('tr', { hasText: 'Golden Hour' }).click();
    await expect.poll(() => page.evaluate(() => !!(window as any).__overtone.useLibrary.getState().scores['golden-hour-3f2a'])).toBe(true);
    await page.waitForTimeout(800); // the notation is requested while the tab is in the background
    await panelTab(page, 'sheet').click();
    const notation = page.locator('.ot-dock-content[data-panel="sheet"] .at-surface > *');
    await expect.poll(() => notation.count(), { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(notation.first()).toBeVisible();
    expect(await page.evaluate(() => [document.scrollingElement!.scrollTop, document.scrollingElement!.scrollLeft])).toEqual([0, 0]);
    await shot(page, '05b-sheet-tab');
    // It also follows the panel into another workspace and back.
    await page.locator('.ot-ws-btn[data-workspace="practice"]').click();
    await expect(notation.first()).toBeVisible();
    await page.locator('.ot-ws-btn[data-workspace="default"]').click();
    await panelTab(page, 'sheet').click();
    await expect(notation.first()).toBeVisible();
    // A notation change made while the Sheet is hidden is drawn when it comes back.
    const sheet = page.getByTestId('sheet-panel');
    const drawn = () => sheet.evaluate((el) => (el.dataset.requestKey && el.dataset.requestKey === el.dataset.renderKey ? el.dataset.renderKey : null));
    await expect.poll(drawn).not.toBeNull();
    const before = await drawn();
    await panelTab(page, 'editor').click();
    await page.evaluate(() => (window as any).__overtone.useInterpretation.getState().set({ transpose: 3 }));
    await page.waitForTimeout(500);
    await panelTab(page, 'sheet').click();
    await expect.poll(async () => { const k = await drawn(); return k !== null && k !== before; }, { timeout: 15_000 }).toBe(true);
    await expect(notation.first()).toBeVisible();
    await page.evaluate(() => (window as any).__overtone.useInterpretation.getState().set({ transpose: 0 }));
    expect(await page.evaluate(() => [document.scrollingElement!.scrollTop, document.scrollingElement!.scrollLeft])).toEqual([0, 0]);
    expect(errors).toEqual([]);
  });

  test('import by file picker and by drag-and-drop, with upload errors as toasts', async ({ page }) => {
    const errors: string[] = [];
    const backend = newBackend();
    await openApp(page, backend, errors);
    await page.evaluate(() => (window as any).__overtone.useUi.getState().setPrefs({ quality: 'fast', language: 'en' }));

    // ⌘I / File ▸ Import… opens the picker.
    const chooserPromise = page.waitForEvent('filechooser');
    await page.getByTestId('toolbar-import').click();
    const chooser = await chooserPromise;
    expect(chooser.isMultiple()).toBe(true);
    await chooser.setFiles({ name: 'take one.wav', mimeType: 'audio/wav', buffer: syntheticWav(1) });
    await expect(page.getByTestId('upload-tray')).toBeVisible();
    await expect(page.getByTestId('files-panel')).toContainText('Uploaded Song');
    await expect.poll(() => page.evaluate(() => (window as any).__overtone.useLibrary.getState().selectedId)).toBe('upload-4');
    await expect(page.getByTestId('upload-tray')).toHaveCount(0);

    // Drag-and-drop anywhere shows the overlay and imports; unsupported files are rejected.
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(64)], 'second.mp3', { type: 'audio/mpeg' }));
      dt.items.add(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
      (window as any).__dropData = dt;
      window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
      window.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(page.getByTestId('drop-overlay')).toBeVisible();
    await shot(page, '10-drop');
    backend.uploadError = 'ffmpeg could not decode second.mp3';
    await page.evaluate(() => {
      const dt = (window as any).__dropData as DataTransfer;
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(page.getByTestId('drop-overlay')).toHaveCount(0);
    await expect(page.getByTestId('toast').filter({ hasText: 'notes.txt' })).toBeVisible();
    await expect(page.getByTestId('toast').filter({ hasText: 'ffmpeg could not decode' })).toBeVisible();
    await expect(page.getByTestId('upload-tray')).toContainText('second.mp3');
    await shot(page, '11-upload-error');

    // The uploads carried the preferences.
    const uploads = backend.calls.filter((c) => c.method === 'POST' && c.path === '/songs');
    expect(uploads.length).toBe(2);
    expect(errors).toEqual([]);
  });

  test('backend offline banner with retry, and empty library', async ({ page }) => {
    const errors: string[] = [];
    const backend = newBackend({ empty: true });
    backend.offline = true;
    page.on('pageerror', (err) => errors.push(err.message));
    await installMocks(page, backend);
    await page.goto('/');
    const banner = page.getByTestId('offline-banner');
    await expect(banner).toBeVisible();
    await expect(page.getByTestId('status-connection')).toContainText('Offline');
    await expect(page.getByTestId('files-panel')).toContainText('Backend offline');
    await shot(page, '12-offline');

    backend.offline = false;
    await banner.getByRole('button', { name: 'Retry' }).click();
    await expect(banner).toHaveCount(0);
    await expect(page.getByTestId('files-panel')).toContainText('No songs yet');
    await expect(page.getByTestId('files-import')).toBeVisible();
    await shot(page, '13-empty');
    expect(errors).toEqual([]);
  });

  test('panel chrome: panel menu, undock, maximize and drag-and-drop docking', async ({ page }) => {
    const errors: string[] = [];
    const backend = newBackend();
    await openApp(page, backend, errors);
    const dock = (fn: string) => page.evaluate(fn);

    // The ≡ glyph on the visible tab opens the panel menu.
    await page.locator('.ot-tab[data-panel="files"][data-location="header"] .ot-tab-menu').click();
    await expect(page.getByRole('menu', { name: 'Panel menu' })).toBeVisible();
    await shot(page, '14-panel-menu');
    await page.getByRole('menuitem', { name: 'Undock Panel' }).click();
    await expect(page.locator('.dv-resize-container .ot-dock-content[data-panel="files"]')).toBeVisible();
    await expect(page.getByTestId('files-panel')).toContainText('Golden Hour'); // still mounted and working
    await shot(page, '15-floating');

    // Maximize the editor's group with ` and restore it.
    await panelTab(page, 'editor').click();
    await page.locator('body').press('`');
    await expect.poll(() => dock('window.__overtone.useDock.getState().maximized')).toBe(true);
    await shot(page, '16-maximized');
    await page.locator('body').press('`');
    await expect.poll(() => dock('window.__overtone.useDock.getState().maximized')).toBe(false);

    // Drag the Mixer tab into the Interpretation group: it becomes a tab there.
    await panelTab(page, 'mixer').dragTo(page.locator('.ot-dock-content[data-panel="interpretation"]'));
    await expect
      .poll(() =>
        dock(`(() => { const api = window.__overtone.useDock.getState().api;
          return api.getPanel('mixer').group.id === api.getPanel('interpretation').group.id; })()`),
      )
      .toBe(true);
    await shot(page, '17-docked');

    // The new arrangement survives a reload.
    await page.waitForTimeout(600); // layout saves are debounced
    await page.reload();
    await expect(page.locator('.dv-groupview').first()).toBeVisible();
    await expect
      .poll(() =>
        dock(`(() => { const api = window.__overtone.useDock.getState().api;
          return !!api && api.getPanel('mixer')?.group.id === api.getPanel('interpretation')?.group.id; })()`),
      )
      .toBe(true);
    expect(errors).toEqual([]);
  });

  test('song actions: export download, re-run with confirmation, failed song, delete', async ({ page }) => {
    const errors: string[] = [];
    const backend = newBackend();
    await openApp(page, backend, errors);
    const files = page.getByTestId('files-panel');
    await files.locator('tr', { hasText: 'Golden Hour' }).click();

    // File ▸ Export ▸ MIDI File… downloads the backend's file.
    const download = page.waitForEvent('download');
    await page.locator('.ot-menubar-item[data-menu="file"]').click();
    await page.getByRole('menuitem', { name: /Export/ }).hover();
    await page.getByRole('menuitem', { name: 'MIDI File…' }).click();
    expect((await download).suggestedFilename()).toBe('golden-hour.mid');
    await expect(page.getByTestId('toast').filter({ hasText: 'Exported MIDI' })).toBeVisible();

    // Re-run analysis asks first; cancelling sends nothing, confirming POSTs /process.
    await page.locator('.ot-menubar-item[data-menu="file"]').click();
    await page.getByRole('menuitem', { name: 'Re-run Analysis…' }).click();
    const confirmDialog = page.getByTestId('confirm-dialog');
    await expect(confirmDialog).toContainText('Re-run the analysis of “Golden Hour”?');
    await confirmDialog.getByRole('button', { name: 'Cancel' }).click();
    expect(backend.calls.some((c) => c.path.endsWith('/process'))).toBe(false);
    await page.getByTestId('history-panel').getByRole('button', { name: 'Re-run All' }).click();
    await confirmDialog.getByRole('button', { name: 'Re-run All' }).click();
    await expect
      .poll(() => backend.calls.find((c) => c.path === '/songs/golden-hour-3f2a/process')?.body)
      .toBe(JSON.stringify({ stages: null, force: true }));

    // A failed song shows its error in History and the status bar.
    await files.locator('tr', { hasText: 'Voice Memo 12' }).click();
    await expect(page.getByTestId('history-panel')).toContainText('Whisper produced no words');
    await expect(page.getByTestId('status-state')).toContainText('Failed: Lyrics');
    await shot(page, '03b-failed-song');
    // Re-run just the failed stage from its row.
    await page.locator('[data-stage="lyrics"]').hover();
    await page.getByRole('button', { name: 'Re-run Lyrics' }).click();
    await expect
      .poll(() => backend.calls.find((c) => c.path === '/songs/voice-memo-12-0d4e/process')?.body)
      .toBe(JSON.stringify({ stages: ['lyrics'], force: true }));

    // Delete through the context menu, confirmed.
    await files.locator('tr', { hasText: 'Paper Boats' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete…' }).click();
    await expect(confirmDialog).toContainText('Delete “Paper Boats”?');
    await shot(page, '03c-confirm-delete');
    await confirmDialog.getByRole('button', { name: 'Delete' }).click();
    await expect(files.locator('tbody tr')).toHaveCount(3);
    await expect(page.getByTestId('toast').filter({ hasText: 'Song deleted' })).toBeVisible();
    expect(backend.calls.some((c) => c.method === 'DELETE' && c.path === '/songs/paper-boats-91c0')).toBe(true);
    expect(errors).toEqual([]);
  });

  test('fits smaller and larger windows', async ({ page }) => {
    const errors: string[] = [];
    await page.setViewportSize({ width: 1280, height: 800 });
    await openApp(page, newBackend(), errors);
    await page.getByTestId('files-panel').locator('tr', { hasText: 'Golden Hour' }).click();
    const size = () =>
      page.evaluate(() => ({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight }));
    expect(await size()).toEqual({ w: 1280, h: 800 });
    await expect(page.getByRole('combobox', { name: 'Search commands' })).toBeVisible();
    await expect(page.getByTestId('statusbar')).toContainText('412.4 GB free');
    for (const p of ['files', 'editor', 'interpretation', 'levels', 'selection', 'history']) {
      await expect(page.locator(`.ot-dock-content[data-panel="${p}"]`)).toBeVisible();
    }
    await shot(page, '18-1280x800');
    await page.setViewportSize({ width: 1920, height: 1080 });
    await expect.poll(size).toEqual({ w: 1920, h: 1080 });
    await shot(page, '19-1920x1080');
    expect(errors).toEqual([]);
  });

  test('menus and shortcuts keep other modules’ commands while their panels are closed', async ({ page }) => {
    const errors: string[] = [];
    await openApp(page, newBackend(), errors);
    for (const p of ['editor', 'practice']) {
      await panelTab(page, p).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Close Panel' }).click();
      await expect(panelTab(page, p)).toHaveCount(0);
    }
    await page.waitForTimeout(600); // layout saves are debounced
    await page.reload();
    await expect(page.locator('.dv-groupview').first()).toBeVisible();
    await expect(panelTab(page, 'editor')).toHaveCount(0);
    const ids = () => page.evaluate(() => (window as any).__overtone.commands.list().map((c: { id: string }) => c.id));
    await expect.poll(ids).toEqual(expect.arrayContaining(['view.zoomIn', 'view.spectral.toggle', 'practice.toggle']));
    await page.locator('.ot-menubar-item[data-menu="view"]').click();
    await expect(page.getByRole('menu', { name: 'View' })).toContainText('Zoom In');
    await page.keyboard.press('Escape');
    expect(errors).toEqual([]);
  });

  test('layouts persist per workspace and reset', async ({ page }) => {
    const errors: string[] = [];
    const backend = newBackend();
    await openApp(page, backend, errors);
    // Close Levels in Default, switch away and back: it stays closed (persisted).
    await panelTab(page, 'levels').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Close Panel' }).click();
    await expect(panelTab(page, 'levels')).toHaveCount(0);
    await page.locator('.ot-ws-btn[data-workspace="arrange"]').click();
    await expect(panelTab(page, 'levels')).toHaveCount(1); // Arrange has its own layout
    await page.locator('.ot-ws-btn[data-workspace="default"]').click();
    await expect(panelTab(page, 'levels')).toHaveCount(0);
    // Survives a reload.
    await page.reload();
    await expect(page.locator('.dv-groupview').first()).toBeVisible();
    await expect(panelTab(page, 'levels')).toHaveCount(0);
    // Reset layout brings it back.
    await page.locator('.ot-ws-btn[data-workspace="default"]').click();
    await page.getByRole('menuitem', { name: 'Reset Layout' }).first().click();
    await expect(panelTab(page, 'levels')).toHaveCount(1);
    expect(errors).toEqual([]);
  });
});
