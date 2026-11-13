/**
 * Playback, Mixer and Levels panels in real Chrome: driven through the UI and
 * the keyboard shortcuts, checked against the engine state, with screenshots
 * (saved to .cache/audio-e2e/screens/) for visual review.
 *
 *   OVERTONE_URL=http://127.0.0.1:5182 npx playwright test e2e/audio-panels.spec.ts
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { STEMS, loadSong, prepareSong, setupPage, type TestSong } from '../src/audio/testing/e2e';

const SHOTS = resolve(dirname(fileURLToPath(import.meta.url)), '../../.cache/audio-e2e/screens');
let fixture: TestSong;

test.beforeAll(() => {
  fixture = prepareSong(40, STEMS);
  mkdirSync(SHOTS, { recursive: true });
});

const state = (page: Page) => page.evaluate(() => (window as any).__overtone.engine.getState());

/** Count "lit" meter pixels (green/yellow/red bars) in a canvas. */
function litPixels(page: Page, testId: string) {
  return page.evaluate((id) => {
    const c = document.querySelector(`[data-testid="${id}"]`) as HTMLCanvasElement | null;
    const ctx = c?.getContext('2d');
    if (!c || !ctx) return -1;
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i + 1] > 140 && d[i + 3] > 0) n++;
    return n;
  }, testId);
}

test('playback, mixer and levels panels: controls, keyboard, meters, look', async ({ page }) => {
  const errors: string[] = [];
  await setupPage(page, fixture.files, errors);
  await loadSong(page, fixture.song, STEMS);
  // A score (key + melody) and an editor selection, as the app would provide them.
  await page.evaluate(() => {
    const o = (window as any).__overtone;
    o.useLibrary.setState({
      selectedId: 'test',
      scores: {
        test: {
          key: { tonic: 'C', mode: 'major', fifths: 0, confidence: 0.9 },
          melody: [{ tick: 0, dur: 480, midi: 72, start_s: 0, end_s: 0.54, cents: 0, lyric: null, confidence: 1 }],
        },
      },
    });
    o.useView.getState().setSelection({ start: 12, end: 16.8 });
  });

  // ---- Mixer: mix source shows one strip; switch to stems ------------------
  await expect(page.getByTestId('strip-mix')).toBeVisible();
  await page.getByTestId('frame-mixer').screenshot({ path: resolve(SHOTS, 'mixer-mix.png') });
  await page.getByTestId('mixer-source').getByRole('radio', { name: 'Stems' }).click();
  for (const s of [...STEMS, 'master']) await expect(page.getByTestId(`strip-${s}`)).toBeVisible();
  expect((await state(page)).source).toBe('stems');

  await page.getByTestId('mute-drums').click();
  await page.getByTestId('solo-vocals').click();
  await page.getByTestId('solo-bass').click();
  let st = await state(page);
  expect(st.stems.drums.muted).toBe(true);
  expect(st.stems.vocals.solo && st.stems.bass.solo).toBe(true);
  await page.getByTestId('solo-vocals').click();
  await page.getByTestId('solo-bass').click();
  await page.getByTestId('mute-drums').click();

  // Fader: drag the vocals cap down, then double-click back to 0 dB.
  const fader = page.getByTestId('fader-vocals');
  const box = (await fader.boundingBox())!;
  const capY = box.y + box.height * 0.2 + 7;
  await page.mouse.move(box.x + box.width - 10, capY);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 10, capY + 40, { steps: 5 });
  await page.mouse.up();
  st = await state(page);
  expect(st.stems.vocals.gain).toBeLessThan(0.9);
  await expect(page.getByTestId('readout-vocals')).not.toHaveText('+0.0');
  await fader.dblclick();
  expect((await state(page)).stems.vocals.gain).toBe(1);
  await page.getByTestId('fader-guitar').focus();
  await page.keyboard.press('PageDown');
  await page.keyboard.press('PageDown');
  await expect(page.getByTestId('readout-guitar')).toHaveText('-6.0');
  // Arrow keys on a focused fader adjust it and do not nudge the transport.
  const before = await page.evaluate(() => (window as any).__overtone.engine.getTime());
  await page.keyboard.press('ArrowUp');
  await expect(page.getByTestId('readout-guitar')).toHaveText('-5.5');
  expect(await page.evaluate(() => (window as any).__overtone.engine.getTime())).toBe(before);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

  // ---- Playback panel --------------------------------------------------------
  await page.getByTestId('speed-90').click();
  expect((await state(page)).speed).toBe(0.9);
  await page.getByLabel('Transpose up a semitone').click();
  await page.getByLabel('Transpose up a semitone').click();
  await expect(page.getByTestId('key-readout')).toHaveText('C major→D major');
  await page.getByTestId('metronome-toggle').click();
  await page.getByTestId('guide-toggle').click();
  st = await state(page);
  expect(st.transpose).toBe(2);
  expect(st.metronome.enabled && st.guide.enabled).toBe(true);

  // ---- Keyboard transport ---------------------------------------------------
  await page.keyboard.press('Space');
  await expect.poll(async () => (await state(page)).playing).toBe(true);
  await page.waitForTimeout(1500);
  expect(await litPixels(page, 'levels-meter')).toBeGreaterThan(50);
  expect(await litPixels(page, 'meter-vocals')).toBeGreaterThan(5);
  expect(await litPixels(page, 'meter-master')).toBeGreaterThan(5);
  await page.screenshot({ path: resolve(SHOTS, 'harness-playing.png') });
  await page.getByTestId('frame-mixer').screenshot({ path: resolve(SHOTS, 'mixer-stems.png') });
  await page.getByTestId('frame-playback').screenshot({ path: resolve(SHOTS, 'playback.png') });
  await page.getByTestId('frame-levels').screenshot({ path: resolve(SHOTS, 'levels.png') });

  await page.keyboard.press(']');
  await expect.poll(async () => (await state(page)).speed).toBe(0.95);
  await page.keyboard.press('[');
  await page.keyboard.press('[');
  await expect.poll(async () => (await state(page)).speed).toBe(0.85);
  await page.keyboard.press('Alt+ArrowDown');
  await expect.poll(async () => (await state(page)).transpose).toBe(1);
  // L loops the editor selection.
  await page.keyboard.press('l');
  st = await state(page);
  expect(st.loopEnabled).toBe(true);
  expect(st.loop).toEqual({ start: 12, end: 16.8 });
  await expect(page.getByTestId('loop-toggle')).toContainText('0:12.000 – 0:16.800');
  // Clearing the range while looping: the button says "Whole song", and that is what loops.
  await page.getByTestId('loop-clear').click();
  await expect(page.getByTestId('loop-toggle')).toContainText('Whole song');
  await expect
    .poll(() => page.evaluate(() => (window as any).__overtone.engine.debug.planAt(Infinity).loop))
    .toEqual({ start: 0, end: fixture.song.duration });
  await page.keyboard.press('l');
  expect((await state(page)).loopEnabled).toBe(false);
  await expect.poll(() => page.evaluate(() => (window as any).__overtone.engine.debug.planAt(Infinity).loop)).toBeNull();
  // Nudge: Shift+→ is 5 s.
  const t0 = await page.evaluate(() => (window as any).__overtone.engine.getTime());
  await page.keyboard.press('Shift+ArrowRight');
  const t1 = await page.evaluate(() => (window as any).__overtone.engine.getTime());
  expect(t1 - t0).toBeGreaterThan(4.9);
  expect(t1 - t0).toBeLessThan(5.2);
  await page.keyboard.press('k');
  await page.keyboard.press('g');
  st = await state(page);
  expect(st.metronome.enabled || st.guide.enabled).toBe(false);
  await page.keyboard.press('Space');
  await expect.poll(async () => (await state(page)).playing).toBe(false);
  await page.keyboard.press('Home');
  expect(await page.evaluate(() => (window as any).__overtone.engine.getTime())).toBe(0);

  // Clip light: push the master to +6 dB on a loud passage.
  await page.evaluate(() => {
    const e = (window as any).__overtone.engine;
    e.setTranspose(0);
    e.setSpeed(1);
    e.setMasterGain(2);
    e.setSource('mix');
    e.seek(12.4);
  });
  await page.keyboard.press('Space');
  await page.waitForTimeout(900);
  await page.keyboard.press('Space');
  await page.getByTestId('frame-levels').screenshot({ path: resolve(SHOTS, 'levels-clip.png') });
  const clipRed = await page.evaluate(() => {
    const c = document.querySelector('[data-testid="levels-meter"]') as HTMLCanvasElement;
    const d = c.getContext('2d')!.getImageData(c.width - 12, 0, 10, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 90) n++;
    return n;
  });
  expect(clipRed).toBeGreaterThan(10);
  await page.getByTestId('frame-mixer').screenshot({ path: resolve(SHOTS, 'mixer-mix-playing.png') });
  expect(errors).toEqual([]);
});

test('in the app shell, mixer meters do no work while the Mixer is a background tab', async ({ page }) => {
  const errors: string[] = [];
  // The real app at '/', with the backend API mocked (empty library; the audio comes from the
  // engine directly). Without a backend the shell shows its offline banner: that is expected.
  await setupPage(page, fixture.files, errors, '/');
  await loadSong(page, fixture.song, STEMS);
  const count = (shown: 'editor' | 'mixer') =>
    page.evaluate(async (shown) => {
      const o = (window as any).__overtone;
      await o.commands.run(`window.show.${shown}`);
      await new Promise((r) => setTimeout(r, 400)); // let the dock settle and the meters catch up
      const e = o.engine;
      const original = e.getStemMeter;
      let reads = 0;
      e.getStemMeter = (name: string) => {
        reads++;
        return original(name);
      };
      await new Promise((r) => setTimeout(r, 1000));
      e.getStemMeter = original;
      const panel = document.querySelector('[data-testid="mixer-panel"]');
      return { reads, mounted: !!panel, onPage: !!panel?.isConnected };
    }, shown);
  await page.evaluate(async () => {
    const e = (window as any).__overtone.engine;
    e.setSource('stems');
    e.seek(5);
    await e.play();
  });
  const hidden = await count('editor');
  const visible = await count('mixer');
  await page.screenshot({ path: resolve(SHOTS, 'app-mixer-playing.png') });
  const hiddenAgain = await count('editor');
  await page.evaluate(() => (window as any).__overtone.engine.pause());
  console.log(`stem-meter reads per second: mixer in background ${hidden.reads}, shown ${visible.reads}, background again ${hiddenAgain.reads}`);
  expect(visible.onPage).toBe(true);
  expect(visible.reads).toBeGreaterThan(30); // ~60 fps × one read per strip
  expect(hidden.reads).toBe(0);
  expect(hiddenAgain.reads).toBe(0);
  expect(errors.filter((m) => !/backend|EventSource|api\//i.test(m))).toEqual([]);
});
