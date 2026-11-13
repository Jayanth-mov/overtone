/**
 * Interaction tests for the Editor panel in Chrome against the mocked backend:
 * seek, select (drag, Shift-extend, edge resize, double-click on lanes), zoom
 * (keys, Ctrl+wheel, buttons, full, selection), scrolling (wheel, scrollbar,
 * overview), follow-playhead paging, loop, transport and multitrack controls.
 *
 *   OVERTONE_URL=http://127.0.0.1:5183 npx playwright test e2e/editor-interaction.spec.ts
 */
import { expect, test, type Page } from '@playwright/test';
import { deflateSync } from 'node:zlib';
import { axisBox, engineReady, engineTime, openEditor, tOf, viewState, WAVE_PREFS, xOf } from '../src/editor/testing/e2e';
import { buildMockSong, MockBackend, type MockSong } from '../src/editor/testing/mockBackend';

let demo: MockSong;
test.beforeAll(() => {
  demo = buildMockSong((d) => deflateSync(d));
});

const BEAT = 60 / 96;
const FIRST_BEAT = 0.42;
const onBeat = (t: number) => Math.abs((t - FIRST_BEAT) / BEAT - Math.round((t - FIRST_BEAT) / BEAT)) < 1e-6;

async function ready(page: Page, prefs: Record<string, unknown> = WAVE_PREFS) {
  await openEditor(page, new MockBackend().add({ ...demo, song: { ...demo.song } }), { prefs });
  await expect(page.getByTestId('editor-waveform').or(page.getByTestId('editor-tracks'))).toBeVisible();
  await engineReady(page);
}

async function waveY(page: Page): Promise<number> {
  const b = await page.getByTestId('editor-waveform').boundingBox();
  return b!.y + b!.height / 2;
}

/** y of a lane row: ruler 24 px, then sections 18, chords 20, lyrics 18 (all lanes on). */
async function laneY(page: Page, lane: 'ruler' | 'sections' | 'chords' | 'lyrics'): Promise<number> {
  const box = await axisBox(page);
  return box.y + { ruler: 12, sections: 24 + 9, chords: 42 + 10, lyrics: 62 + 9 }[lane];
}

function scoreSpans(page: Page, kind: 'chords' | 'sections') {
  return page.evaluate((k) => {
    const lib = (window as any).__overtone.useLibrary.getState();
    const score = lib.scores[lib.selectedId];
    return (score[k] as { start_s: number; end_s: number }[]).map((s) => ({ start: s.start_s, end: s.end_s }));
  }, kind);
}

test.describe('editor interactions', () => {
  test('click seeks, drag selects (snapped), Shift extends, edges resize', async ({ page }) => {
    await ready(page);
    const box = await axisBox(page);
    const y = await waveY(page);
    let v = await viewState(page);
    expect(v.start).toBe(0);
    expect(v.end).toBeCloseTo(demo.song.duration_s, 3);

    // Click: seek, no selection.
    const x = box.x + box.width * 0.25;
    await page.mouse.click(x, y);
    expect(await engineTime(page)).toBeCloseTo(tOf(x, v, box), 1);
    expect((await viewState(page)).selection).toBeNull();

    // Drag: a selection snapped to beats; the playhead moves to its start.
    await page.mouse.move(box.x + box.width * 0.3, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.35, y, { steps: 4 });
    await page.mouse.move(box.x + box.width * 0.4, y, { steps: 4 });
    await page.mouse.up();
    v = await viewState(page);
    const sel = v.selection!;
    expect(sel).not.toBeNull();
    expect(onBeat(sel.start) && onBeat(sel.end)).toBe(true);
    expect(sel.start).toBeCloseTo(tOf(box.x + box.width * 0.3, v, box), 0);
    expect(sel.end).toBeCloseTo(tOf(box.x + box.width * 0.4, v, box), 0);
    expect(await engineTime(page)).toBeCloseTo(sel.start, 3);

    // Shift+click past the end extends the selection.
    await page.keyboard.down('Shift');
    await page.mouse.click(box.x + box.width * 0.5, y);
    await page.keyboard.up('Shift');
    const ext = (await viewState(page)).selection!;
    expect(ext.start).toBeCloseTo(sel.start, 6);
    expect(ext.end).toBeGreaterThan(sel.end + 10);

    // Drag the left edge further left.
    const edgeX = xOf(ext.start, v, box);
    await page.mouse.move(edgeX, y);
    await page.mouse.down();
    await page.mouse.move(edgeX - 60, y, { steps: 5 });
    await page.mouse.up();
    const resized = (await viewState(page)).selection!;
    expect(resized.end).toBeCloseTo(ext.end, 6);
    expect(resized.start).toBeLessThan(ext.start - 3);

    // Alt bypasses snapping.
    await page.keyboard.down('Alt');
    await page.mouse.move(box.x + box.width * 0.6 + 0.37, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.65 + 0.21, y, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Alt');
    const free = (await viewState(page)).selection!;
    expect(onBeat(free.start) && onBeat(free.end)).toBe(false);
  });

  test('ruler click and drag scrub the playhead', async ({ page }) => {
    await ready(page);
    const box = await axisBox(page);
    const v = await viewState(page);
    const y = await laneY(page, 'ruler');
    await page.mouse.move(box.x + 100, y);
    await page.mouse.down();
    await page.mouse.move(box.x + 400, y, { steps: 6 });
    expect(await engineTime(page)).toBeCloseTo(tOf(box.x + 400, v, box), 1);
    await page.mouse.up();
    expect((await viewState(page)).selection).toBeNull();
  });

  test('double-click selects the chord, section or lyric under the cursor', async ({ page }) => {
    await ready(page);
    const box = await axisBox(page);
    const v = await viewState(page);
    const chords = await scoreSpans(page, 'chords');
    const sections = await scoreSpans(page, 'sections');
    const t = 61.3;
    const chord = chords.find((c) => c.start <= t && t < c.end)!;
    const section = sections.find((s) => s.start <= t && t < s.end)!;

    await page.mouse.dblclick(xOf(t, v, box), await laneY(page, 'chords'));
    expect((await viewState(page)).selection).toEqual(chord);
    expect(await engineTime(page)).toBeCloseTo(chord.start, 3);

    await page.mouse.dblclick(xOf(t, v, box), await laneY(page, 'sections'));
    expect((await viewState(page)).selection).toEqual(section);

    // In the waveform: the section under the cursor.
    await page.mouse.dblclick(xOf(100, v, box), await waveY(page));
    const s100 = sections.find((s) => s.start <= 100 && 100 < s.end)!;
    expect((await viewState(page)).selection).toEqual(s100);
  });

  test('keyboard and wheel zoom stay anchored at the mouse', async ({ page }) => {
    await ready(page);
    const box = await axisBox(page);
    const y = await waveY(page);
    const x = box.x + box.width * 0.7;
    await page.mouse.move(x, y);
    let v = await viewState(page);
    const anchor = tOf(x, v, box);
    const span0 = v.end - v.start;

    await page.keyboard.press('=');
    v = await viewState(page);
    expect(v.end - v.start).toBeCloseTo(span0 / 1.5, 3);
    expect(tOf(x, v, box)).toBeCloseTo(anchor, 2);

    await page.keyboard.press('=');
    await page.keyboard.press('-');
    v = await viewState(page);
    expect(v.end - v.start).toBeCloseTo(span0 / 1.5, 3);
    expect(tOf(x, v, box)).toBeCloseTo(anchor, 2);

    // Ctrl + wheel (also what a trackpad pinch sends).
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -120);
    await page.keyboard.up('Control');
    const zoomed = await viewState(page);
    expect(zoomed.end - zoomed.start).toBeLessThan(v.end - v.start);
    expect(tOf(x, zoomed, box)).toBeCloseTo(anchor, 1);

    // Plain wheel scrolls horizontally.
    const before = zoomed.start;
    await page.mouse.wheel(0, 200);
    await expect.poll(async () => (await viewState(page)).start).toBeGreaterThan(before);
    const after = await viewState(page);
    expect(after.end - after.start).toBeCloseTo(zoomed.end - zoomed.start, 6);

    // \ shows the whole song again.
    await page.keyboard.press('Backslash');
    v = await viewState(page);
    expect(v.start).toBe(0);
    expect(v.end).toBeCloseTo(demo.song.duration_s, 3);
  });

  test('a pinch (Ctrl+wheel) anywhere over the editor zooms the timeline, never the page', async ({ page }) => {
    // Ctrl+wheel that nobody cancels is the browser's own page zoom (a trackpad pinch sends it).
    await page.addInitScript(() => {
      (window as any).__pageZooms = 0;
      window.addEventListener('wheel', (e) => {
        if (e.ctrlKey && !e.defaultPrevented) (window as any).__pageZooms++;
      });
    });
    await ready(page);
    const pinch = async (x: number, y: number) => {
      await page.mouse.move(x, y);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, -60);
      await page.keyboard.up('Control');
    };
    const scale = (await page.locator('.ot-ed-band-scale').first().boundingBox())!;
    const span0 = (await viewState(page)).end - (await viewState(page)).start;
    await pinch(scale.x + scale.width / 2, scale.y + scale.height / 2);
    // Over the dB scale it zooms the timeline (anchored at the right edge)…
    const v = await viewState(page);
    expect(v.end - v.start).toBeLessThan(span0);
    expect(v.end).toBeCloseTo(demo.song.duration_s, 3);
    // …and over the transport strip it at least leaves the page alone.
    const strip = (await page.locator('.ot-ed-transport').boundingBox())!;
    await pinch(strip.x + strip.width / 2, strip.y + strip.height / 2);
    expect(await page.evaluate(() => (window as any).__pageZooms)).toBe(0);
  });

  test('zoom to selection, zoom buttons, scrollbar and overview', async ({ page }) => {
    await ready(page);
    await page.evaluate(() => (window as any).__overtone.useView.getState().setSelection({ start: 40, end: 50 }));
    await page.getByRole('button', { name: 'Zoom to selection' }).click();
    let v = await viewState(page);
    expect(v.start).toBeLessThan(40);
    expect(v.start).toBeGreaterThan(39);
    expect(v.end).toBeGreaterThan(50);
    expect(v.end).toBeLessThan(51);

    await page.getByRole('button', { name: 'Zoom out full' }).click();
    await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
    v = await viewState(page);
    expect(v.end - v.start).toBeCloseTo(demo.song.duration_s / 1.5, 2);

    // Scrollbar: drag the thumb right.
    const thumb = page.locator('.ot-ed-hscroll-thumb');
    const tb = (await thumb.boundingBox())!;
    await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
    await page.mouse.down();
    await page.mouse.move(tb.x + tb.width / 2 + 150, tb.y + tb.height / 2, { steps: 5 });
    await page.mouse.up();
    const scrolled = await viewState(page);
    expect(scrolled.start).toBeGreaterThan(v.start + 5);
    expect(scrolled.end - scrolled.start).toBeCloseTo(v.end - v.start, 6);

    // Overview: drag the window back left, then double-click to show everything.
    const ov = (await page.getByTestId('editor-overview').boundingBox())!;
    const winX = ov.x + ((scrolled.start + scrolled.end) / 2 / scrolled.duration) * ov.width;
    await page.mouse.move(winX, ov.y + ov.height / 2);
    await page.mouse.down();
    await page.mouse.move(winX - 120, ov.y + ov.height / 2, { steps: 5 });
    await page.mouse.up();
    const panned = await viewState(page);
    expect(panned.start).toBeLessThan(scrolled.start - 5);
    await page.mouse.dblclick(ov.x + 10, ov.y + ov.height / 2);
    v = await viewState(page);
    expect(v.start).toBe(0);
    expect(v.end).toBeCloseTo(demo.song.duration_s, 3);
  });

  test('dragging a selection past the edge auto-scrolls', async ({ page }) => {
    await ready(page);
    await page.evaluate(() => (window as any).__overtone.useView.getState().setView(20, 40));
    const box = await axisBox(page);
    const y = await waveY(page);
    await page.mouse.move(box.x + box.width * 0.5, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 60, y, { steps: 6 });
    await page.waitForTimeout(600);
    const v = await viewState(page);
    await page.mouse.up();
    expect(v.start).toBeGreaterThan(21);
    expect(v.selection!.end).toBeGreaterThan(40);
  });

  test('L loops the selection, Shift+D cycles the spectral display, timecode toggles format', async ({ page }) => {
    await ready(page);
    await page.evaluate(() => (window as any).__overtone.useView.getState().setSelection({ start: 30.42, end: 35.42 }));
    await page.keyboard.press('l');
    let st = await page.evaluate(() => (window as any).__overtone.engine.getState());
    expect(st.loopEnabled).toBe(true);
    expect(st.loop).toEqual({ start: 30.42, end: 35.42 });
    await expect(page.getByRole('button', { name: 'Loop playback' })).toHaveAttribute('aria-pressed', 'true');
    // While looping, a new selection moves the loop.
    await page.evaluate(() => (window as any).__overtone.useView.getState().setSelection({ start: 40.42, end: 45.42 }));
    st = await page.evaluate(() => (window as any).__overtone.engine.getState());
    expect(st.loop).toEqual({ start: 40.42, end: 45.42 });
    await page.keyboard.press('l');
    st = await page.evaluate(() => (window as any).__overtone.engine.getState());
    expect(st.loopEnabled).toBe(false);

    expect((await viewState(page)).spectral).toBe('split');
    await page.keyboard.press('Shift+D');
    expect((await viewState(page)).spectral).toBe('only');
    await page.keyboard.press('Shift+D');
    expect((await viewState(page)).spectral).toBe('off');
    await page.keyboard.press('Shift+D');
    expect((await viewState(page)).spectral).toBe('split');

    await page.getByTestId('editor-timecode').click();
    expect((await viewState(page)).timeFormat).toBe('bars');
    await expect(page.getByTestId('editor-timecode')).toHaveText(/^\d+\.\d\.\d{3}$/);
    await page.getByTestId('editor-timecode').click();
    await expect(page.getByTestId('editor-timecode')).toHaveText(/^\d+:\d\d\.\d{3}$/);
  });

  test('transport buttons and page-style follow while playing', async ({ page }) => {
    await ready(page);
    await page.evaluate(() => {
      const o = (window as any).__overtone;
      o.useView.getState().setView(10, 20);
      o.engine.seek(19.2);
    });
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await expect.poll(() => engineTime(page), { timeout: 10_000 }).toBeGreaterThan(20.4);
    const v = await viewState(page);
    // The page turned: same span, playhead near the left edge.
    expect(v.end - v.start).toBeCloseTo(10, 3);
    expect(v.start).toBeGreaterThan(19);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    expect(await page.evaluate(() => (window as any).__overtone.engine.getState().playing)).toBe(false);

    await page.getByRole('button', { name: 'Go to end' }).click();
    expect(await engineTime(page)).toBeCloseTo(demo.song.duration_s, 1);
    await page.getByRole('button', { name: 'Go to start' }).click();
    expect(await engineTime(page)).toBe(0);
    await expect(page.getByRole('button', { name: 'Record' })).toBeDisabled();
  });

  test('a playhead the user scrolled away from during playback is left alone', async ({ page }) => {
    await ready(page);
    await page.evaluate(async () => {
      const o = (window as any).__overtone;
      o.useView.getState().setView(10, 20);
      o.engine.seek(12);
      await o.engine.play();
    });
    await expect.poll(() => engineTime(page)).toBeGreaterThan(12.2);
    // Scroll ahead with the wheel while it plays: the view must stay where the user put it.
    const box = await axisBox(page);
    await page.mouse.move(box.x + box.width / 2, await waveY(page));
    for (let i = 0; i < 8; i++) await page.mouse.wheel(0, 400);
    const away = await viewState(page);
    expect(away.start).toBeGreaterThan((await engineTime(page)) + 5); // the playhead is off screen
    await page.waitForTimeout(500);
    const later = await viewState(page);
    expect([later.start, later.end]).toEqual([away.start, away.end]);
    // A seek to somewhere off screen still turns the page to the playhead.
    await page.evaluate(() => (window as any).__overtone.engine.seek(100));
    await expect.poll(async () => (await viewState(page)).end).toBeGreaterThan(100);
    const v = await viewState(page);
    expect(v.start).toBeLessThan(100);
    expect(v.end - v.start).toBeCloseTo(away.end - away.start, 6);
    await page.evaluate(() => (window as any).__overtone.engine.pause());
  });

  test('clicking the editor takes keyboard focus from a text field elsewhere', async ({ page }) => {
    await ready(page);
    // A text field outside the editor (like the Files filter) has the focus.
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.id = 'outside';
      input.placeholder = 'Filter';
      Object.assign(input.style, { position: 'fixed', top: '0', right: '0', zIndex: '9' });
      document.body.appendChild(input);
      input.focus();
    });
    const box = await axisBox(page);
    await page.mouse.click(box.x + box.width * 0.4, await waveY(page));
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('editor');
    const span0 = (await viewState(page)).end - (await viewState(page)).start;
    await page.keyboard.press('=');
    const v = await viewState(page);
    expect(v.end - v.start).toBeCloseTo(span0 / 1.5, 3);
    expect(await page.locator('#outside').inputValue()).toBe('');
    // Toolbar buttons keep the focus off themselves, but still take it from the field.
    await page.locator('#outside').focus();
    await page.getByRole('button', { name: 'Zoom out full' }).click();
    await page.keyboard.press('=');
    expect(await page.locator('#outside').inputValue()).toBe('');
  });

  test('track meters follow playback and hold their peak', async ({ page }) => {
    await ready(page, { ...WAVE_PREFS, mode: 'multitrack' });
    await page.waitForFunction(() => (window as any).__overtone.engine.getState().availableStems.length === 6, null, { timeout: 60_000 });
    const drums = page.getByTestId('editor-track-drums');
    await page.evaluate(async () => {
      const o = (window as any).__overtone;
      o.engine.setSource('stems');
      o.engine.seek(60); // chorus: everything plays
      await o.engine.play();
    });
    // The lit part grows (the cover shrinks) and a peak-hold line appears.
    await expect
      .poll(async () => drums.locator('.ot-ed-meter-cover').first().evaluate((el) => parseFloat((el as HTMLElement).style.height || '100')))
      .toBeLessThan(80);
    await expect(drums.locator('.ot-ed-meter-hold').first()).toBeVisible();
    await page.evaluate(() => (window as any).__overtone.engine.pause());
    // After a pause the hold line stays up for a moment before it falls.
    await page.waitForTimeout(300);
    await expect(drums.locator('.ot-ed-meter-hold').first()).toBeVisible();
  });

  test('a focused volume slider takes the arrow keys (no playhead nudge)', async ({ page }) => {
    await ready(page, { ...WAVE_PREFS, mode: 'multitrack' });
    await page.waitForFunction(() => (window as any).__overtone.engine.getState().availableStems.length === 6, null, { timeout: 60_000 });
    await page.evaluate(() => (window as any).__overtone.engine.seek(30));
    const slider = page.getByTestId('editor-track-bass').getByRole('slider', { name: 'Bass volume' });
    await slider.focus();
    const g0 = await page.evaluate(() => (window as any).__overtone.engine.getState().stems.bass?.gain ?? 1);
    for (let i = 0; i < 40; i++) await page.keyboard.press('ArrowLeft');
    const st = await page.evaluate(() => (window as any).__overtone.engine.getState());
    expect(st.stems.bass.gain).toBeLessThan(g0);
    expect(await engineTime(page)).toBeCloseTo(30, 3);
  });

  test('lane toggles show and hide lanes', async ({ page }) => {
    await ready(page);
    const h0 = (await axisBox(page)).height;
    await page.getByRole('button', { name: 'Lyrics', exact: true }).click();
    await expect.poll(async () => (await axisBox(page)).height).toBe(h0 - 18);
    await page.getByRole('button', { name: 'Sections', exact: true }).click();
    await expect.poll(async () => (await axisBox(page)).height).toBe(h0 - 36);
    const lanes = await page.evaluate(() => (window as any).__overtone.useView.getState().showLanes);
    expect(lanes).toEqual({ sections: false, chords: true, beats: true, lyrics: false });
  });

  test('multitrack: mute, solo and volume drive the engine', async ({ page }) => {
    await ready(page, { ...WAVE_PREFS, mode: 'multitrack' });
    await page.waitForFunction(() => (window as any).__overtone.engine.getState().availableStems.length === 6, null, { timeout: 60_000 });
    const vocals = page.getByTestId('editor-track-vocals');
    await vocals.getByRole('button', { name: 'Mute Vocals' }).click();
    let st = await page.evaluate(() => (window as any).__overtone.engine.getState());
    expect(st.stems.vocals.muted).toBe(true);
    expect(st.source).toBe('stems');
    await expect(vocals.getByRole('button', { name: 'Mute Vocals' })).toHaveAttribute('aria-pressed', 'true');

    await page.getByTestId('editor-track-drums').getByRole('button', { name: 'Solo Drums' }).click();
    st = await page.evaluate(() => (window as any).__overtone.engine.getState());
    expect(st.stems.drums.solo).toBe(true);

    const slider = page.getByTestId('editor-track-bass').getByRole('slider', { name: 'Bass volume' });
    await slider.fill('500');
    st = await page.evaluate(() => (window as any).__overtone.engine.getState());
    expect(st.stems.bass.gain).toBeGreaterThan(0.05);
    expect(st.stems.bass.gain).toBeLessThan(0.2); // -21 dB

    await page.getByRole('button', { name: 'Mix', exact: true }).click();
    st = await page.evaluate(() => (window as any).__overtone.engine.getState());
    expect(st.source).toBe('mix');

    // Clicking in a clip seeks like the waveform does.
    const box = await axisBox(page);
    const v = await viewState(page);
    const clip = (await page.getByTestId('editor-track-piano').locator('[data-status]').boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.5, clip.y + clip.height / 2);
    expect(await engineTime(page)).toBeCloseTo(tOf(box.x + box.width * 0.5, v, box), 1);
  });
});
