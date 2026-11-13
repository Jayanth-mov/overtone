/**
 * Audio engine end-to-end tests in real Chrome (Web Audio, AudioWorklet,
 * Signalsmith Stretch). A synthetic 6-stem song (WAV files generated into
 * .cache/audio-e2e/, see src/audio/testing/fixtures.ts) is served through
 * page.route, so no backend is needed. The tests run on the audio module's own
 * page (src/audio/testing/harness.html), independent of the app shell.
 *
 *   # with the Vite dev server on 5182:
 *   OVERTONE_URL=http://127.0.0.1:5182 npx playwright test e2e/audio-engine.spec.ts
 *
 * Exactness checks use a recorder AudioWorklet tapped onto the engine's
 * channel strips / buses: it captures audio by absolute context frame, so the
 * position of a sample-exact marker impulse can be compared with where the
 * engine's own timeline says that song position is rendered.
 */
import { expect, test } from '@playwright/test';
import { STEMS, loadSong as load, measureRate, prepareSong, setupPage as setup, waitAudible, type TestSong } from '../src/audio/testing/e2e';
import type { Page } from '@playwright/test';

const DURATION = 40;
let fixture: TestSong;

test.beforeAll(() => {
  fixture = prepareSong(DURATION, STEMS);
});

const setupPage = (page: Page, errors: string[]) => setup(page, fixture.files, errors);
const loadSong = (page: Page) => load(page, fixture.song, STEMS);

test.describe('audio engine', () => {
  test('clock advances at 0.75× / 1× / 1.25× and stays monotonic', async ({ page }) => {
    const errors: string[] = [];
    await setupPage(page, errors);
    await loadSong(page);
    for (const rate of [0.75, 1, 1.25]) {
      await page.evaluate((rate) => (window as any).__t.playFrom(3, { speed: rate }), rate);
      await waitAudible(page);
      const m = await measureRate(page, 2.5);
      console.log(`rate ${rate}: clock slope ${m.slope.toFixed(4)} (${m.samples} samples)`);
      expect(m.monotonic).toBe(true);
      expect(Math.abs(m.slope - rate)).toBeLessThan(0.01);
    }
    await page.evaluate(() => (window as any).__overtone.engine.pause());
    expect(errors).toEqual([]);
  });

  test('stems stay sample-aligned with each other, with the mix and with the clock', async ({ page }) => {
    const errors: string[] = [];
    await setupPage(page, errors);
    await loadSong(page);
    for (const speed of [1, 0.75, 1.25]) {
      const marker = speed === 1 ? 12.5 : speed < 1 ? 17.5 : 22.5;
      const r = await page.evaluate(
        async ({ speed, marker }) => {
          const t = (window as any).__t;
          const e = t.e();
          // Record a window centred on where the plan says the marker impulse is rendered.
          const grab = async (source: string, taps: string[]) => {
            await t.playFrom(marker - 1.2, { speed, source });
            const plan = e.debug.planAt(Infinity);
            const expected = t.ctxForSong(marker);
            const rec = await t.record(taps, expected - 0.1, 0.2);
            e.pause();
            const ef = Math.round(expected * rec.sr);
            return { mode: plan.mode, sr: rec.sr, ef, startFrame: rec.startFrame, data: rec.data as Float32Array[] };
          };
          const stems = await grab('stems', ['vocals', 'bass', 'master']);
          const mix = await grab('mix', ['mix']);
          const sr = stems.sr;
          // Lag (frames) that best aligns b to a; both windows are centred on their expected frame.
          const lag = (a: Float32Array, b: Float32Array, max: number) => {
            let best = 0;
            let bv = -Infinity;
            const mid = a.length >> 1;
            const half = Math.round(0.02 * sr);
            for (let L = -max; L <= max; L++) {
              let s = 0;
              for (let i = mid - half; i < mid + half; i++) s += a[i] * (b[i + L] ?? 0);
              if (s > bv) {
                bv = s;
                best = L;
              }
            }
            return best;
          };
          const peakErr = (d: Float32Array, startFrame: number, ef: number) => {
            // Through the stretcher the click is smeared and its peak can fall below the peaks of
            // a bass note under it, so the raw peak may be the bass waveform. A first difference
            // (a steep high-pass) keeps the broadband click and drops the low notes.
            const x = speed === 1 ? d : d.map((v, i) => (i > 0 ? v - d[i - 1] : 0));
            const p = t.peakNear(x, startFrame, ef, Math.round(0.05 * sr));
            return { errMs: ((p.frame - ef) / sr) * 1000, value: p.value };
          };
          return {
            mode: stems.mode,
            mixMode: mix.mode,
            sr,
            lagVocalsBass: lag(stems.data[0], stems.data[1], Math.round(0.005 * sr)),
            lagStemsMix: lag(stems.data[2], mix.data[0], Math.round(0.005 * sr)),
            clock: {
              vocals: peakErr(stems.data[0], stems.startFrame, stems.ef),
              bass: peakErr(stems.data[1], stems.startFrame, stems.ef),
              stemsMaster: peakErr(stems.data[2], stems.startFrame, stems.ef),
              mix: peakErr(mix.data[0], mix.startFrame, mix.ef),
            },
          };
        },
        { speed, marker },
      );
      console.log(
        `align @${speed}× (${r.mode}): vocals↔bass lag ${r.lagVocalsBass} frames, stems↔mix lag ${r.lagStemsMix} frames; impulse vs clock: ` +
          Object.entries(r.clock)
            .map(([n, p]: [string, any]) => `${n} ${p.errMs.toFixed(3)} ms`)
            .join(', '),
      );
      const direct = speed === 1;
      expect(r.mode).toBe(direct ? 'direct' : 'stretch');
      expect(r.mixMode).toBe(r.mode);
      // Stems come out of one buffer clock (direct) or one multichannel stretcher: no lag at all.
      expect(r.lagVocalsBass).toBe(0);
      // Direct: the mix and the stems are sample-identical in time. Stretched, the mix runs in its
      // own processor with the same time map; a phase vocoder places a (smeared) transient within a
      // few ms depending on its frame phase, so only the clock check below applies to it.
      if (direct) expect(r.lagStemsMix).toBe(0);
      // Where the impulse is heard vs where the clock says that song position plays: sample-exact
      // when direct. Through the stretcher a click is smeared over its 120 ms window; located on
      // the high-passed signal (see peakErr) it lands within a few ms of the clock depending on
      // where the STFT frames fall (measured: within ±4.3 ms over repeated runs). The time map
      // itself is exact: see the loop test, where the click period through the stretcher is exact
      // to ±0.02 ms.
      for (const p of Object.values(r.clock) as any[]) {
        expect(p.value).toBeGreaterThan(direct ? 0.3 : 0.05);
        expect(Math.abs(p.errMs)).toBeLessThanOrEqual(direct ? 1.5 / (r.sr / 1000) : 8);
      }
    }
    expect(errors).toEqual([]);
  });

  test('seek while playing, stop returns to the start, end of song stops', async ({ page }) => {
    const errors: string[] = [];
    await setupPage(page, errors);
    await loadSong(page);
    for (const speed of [1, 0.75]) {
      const r = await page.evaluate(async (speed) => {
        const t = (window as any).__t;
        const e = t.e();
        await t.playFrom(5, { speed });
        await t.sleep(600);
        const lead = e.debug.leadTime();
        const outputLatency = e.getOutputLatency();
        e.seek(20);
        const right = e.getTime();
        const audibleAtSeek = e.debug.audibleTime();
        const startAt = e.debug.planAt(Infinity).ctx; // context time the new audio starts
        // Positions after the seek start at 20 and never go backwards.
        let prev = -Infinity;
        let monotonic = true;
        const t0 = performance.now();
        while (performance.now() - t0 < 1200) {
          await new Promise((r) => requestAnimationFrame(r));
          const v = e.getTime();
          if (v < prev - 1e-9) monotonic = false;
          prev = v;
        }
        const wall = (performance.now() - t0) / 1000;
        const after = e.getTime();
        const audibleAfter = e.debug.audibleTime();
        e.stop();
        return { right, after, wall, audibleAtSeek, startAt, audibleAfter, lead, outputLatency, monotonic, playing: e.getState().playing, back: e.getTime() };
      }, speed);
      const audioElapsed = r.audibleAfter - r.audibleAtSeek;
      console.log(
        `seek @${speed}×: right after seek ${r.right.toFixed(4)}; ${r.wall.toFixed(2)} s wall / ${audioElapsed.toFixed(2)} s audio later ` +
          `${r.after.toFixed(3)}; heard ${((r.startAt - r.audibleAtSeek) * 1000).toFixed(0)} ms after the seek ` +
          `(lead ${(r.lead * 1000).toFixed(0)} ms + output latency ${(r.outputLatency * 1000).toFixed(0)} ms)`,
      );
      expect(r.right).toBeCloseTo(20, 6);
      expect(r.monotonic).toBe(true);
      expect(r.lead).toBeLessThan(speed === 1 ? 0.05 : 0.25); // direct 40 ms, stretched ~210 ms
      // The new position is heard after the lead time plus the device's output latency (which
      // varies with the output device: ~30 ms to ~170 ms seen here)…
      expect(r.startAt - r.audibleAtSeek).toBeLessThan(r.lead + r.outputLatency + 0.03);
      // …and from then on the clock advances at `speed` per second of AUDIO. (Measured on the audio
      // clock, not the wall clock: under heavy machine load Chrome's audio thread can fall behind real
      // time, and the clock rightly follows what is heard.)
      expect(Math.abs(r.after - (20 + Math.max(0, r.audibleAfter - r.startAt) * speed))).toBeLessThan(0.005);
      expect(audioElapsed).toBeGreaterThan(0.5); // the audio really ran
      expect(r.playing).toBe(false);
      expect(r.back).toBeCloseTo(5, 6);
    }
    const end = await page.evaluate(async (dur) => {
      const t = (window as any).__t;
      const e = t.e();
      await t.playFrom(dur - 0.8);
      await t.waitFor(() => !e.getState().playing, 5000);
      const atEnd = e.getTime();
      await e.play();
      await t.sleep(400);
      const restarted = e.getTime();
      e.pause();
      return { atEnd, restarted };
    }, fixture.song.duration);
    expect(end.atEnd).toBeCloseTo(fixture.song.duration, 3);
    expect(end.restarted).toBeLessThan(0.5);
    expect(errors).toEqual([]);
  });

  test('loop wraps the clock and the audio (direct and stretched)', async ({ page }) => {
    const errors: string[] = [];
    await setupPage(page, errors);
    await loadSong(page);
    for (const speed of [1, 1.25]) {
      const r = await page.evaluate(async (speed) => {
        const t = (window as any).__t;
        const e = t.e();
        e.pause();
        e.setLoop({ start: 12, end: 13.5 });
        e.setLoopEnabled(true);
        // Start past the loop: play() with an enabled loop starts at its beginning.
        await t.playFrom(14, { speed, source: 'stems' });
        const startPos = e.getTime();
        const samples: number[] = [];
        const t0 = performance.now();
        while (performance.now() - t0 < 4000) {
          await new Promise((r) => requestAnimationFrame(r));
          samples.push(e.getTime());
        }
        let wraps = 0;
        let backwardsInside = 0;
        let outside = 0;
        for (let i = 1; i < samples.length; i++) {
          if (samples[i] < samples[i - 1] - 1e-9) {
            if (samples[i - 1] > 13.3 && samples[i] < 12.2) wraps++;
            else backwardsInside++;
          }
          if (samples[i] < 12 - 1e-6 || samples[i] > 13.5 + 1e-6) outside++;
        }
        // Audio: the marker impulse at 12.5 must come back once per pass, every 1.5 s / speed.
        // Find the strongest sample in the first pass, then look for the repeats one period apart.
        const period = 1.5 / speed;
        const rec = await t.record(['vocals'], e.debug.context().currentTime + 0.1, 3.4);
        const d: Float32Array = rec.data[0];
        const sr = rec.sr;
        const first = t.peakNear(d, rec.startFrame, rec.startFrame + Math.round((period / 2) * sr), Math.round((period / 2) * sr));
        const peaks: number[] = [first.frame];
        for (let k = 1; first.frame - rec.startFrame + Math.round((k * period + 0.02) * sr) < d.length; k++) {
          peaks.push(t.peakNear(d, rec.startFrame, first.frame + Math.round(k * period * sr), Math.round(0.02 * sr)).frame);
        }
        e.pause();
        e.setLoopEnabled(false);
        return { startPos, wraps, backwardsInside, outside, peaks, sr };
      }, speed);
      const period = 1.5 / speed;
      const gaps = r.peaks.slice(1).map((f: number, i: number) => (f - r.peaks[i]) / r.sr);
      console.log(`loop @${speed}×: ${r.wraps} clock wraps; impulse spacing ${gaps.map((g: number) => g.toFixed(5)).join(', ')} s (expected ${period.toFixed(5)})`);
      expect(r.startPos).toBeCloseTo(12, 6);
      expect(r.outside).toBe(0);
      expect(r.backwardsInside).toBe(0);
      expect(r.wraps).toBeGreaterThanOrEqual(Math.floor(3.5 / period) - 1);
      expect(r.peaks.length).toBeGreaterThanOrEqual(2);
      for (const g of gaps) expect(Math.abs(g - period)).toBeLessThan(speed === 1 ? 2 / r.sr : 0.004);
    }

    // Start before the loop (e.g. practice mode's pre-roll): play from there into the loop, then wrap.
    for (const speed of [1, 0.8]) {
      const pre = await page.evaluate(async (speed) => {
        const t = (window as any).__t;
        const e = t.e();
        e.setLoop({ start: 12, end: 13.5 });
        e.setLoopEnabled(true);
        await t.playFrom(11.5, { speed, source: 'mix' });
        const startPos = e.getTime();
        // Long enough for the first wrap (2 s of song at 0.8× + lead + device latency) and some more.
        const samples: number[] = [];
        const t0 = performance.now();
        while (performance.now() - t0 < 4200) {
          await new Promise((r) => requestAnimationFrame(r));
          samples.push(e.getTime());
        }
        e.pause();
        e.setLoopEnabled(false);
        return { startPos, samples };
      }, speed);
      const firstWrap = pre.samples.findIndex((s: number, i: number) => i > 0 && s < pre.samples[i - 1]);
      const before = pre.samples.slice(0, firstWrap);
      const after = pre.samples.slice(firstWrap);
      console.log(`loop pre-roll @${speed}×: from ${pre.startPos.toFixed(3)}, first wrap after ${before.length} frames`);
      expect(pre.startPos).toBeCloseTo(11.5, 6);
      expect(firstWrap).toBeGreaterThan(0);
      expect(before.some((s: number) => s < 12)).toBe(true); // the pre-roll is heard
      expect(Math.max(...before)).toBeLessThanOrEqual(13.5 + 1e-6);
      expect(after.every((s: number) => s >= 12 - 1e-6 && s <= 13.5 + 1e-6)).toBe(true);
    }
    expect(errors).toEqual([]);
  });

  test('metronome clicks land on the beat grid at 1× and 0.75×, across loop wraps', async ({ page }) => {
    const errors: string[] = [];
    await setupPage(page, errors);
    await loadSong(page);
    const cases: Array<{ speed: number; loop: { start: number; end: number } | null }> = [
      { speed: 1, loop: null },
      { speed: 0.75, loop: null },
      { speed: 1, loop: { start: 6.0, end: 7.8 } },
    ];
    for (const { speed, loop } of cases) {
      const r = await page.evaluate(
        async ({ speed, loop, beats, downbeats }) => {
          const t = (window as any).__t;
          const e = t.e();
          e.pause();
          e.setMetronome({ enabled: true, volume: 1, countInBars: 0 });
          if (loop) {
            e.setLoop(loop);
            e.setLoopEnabled(true);
          } else e.setLoopEnabled(false);
          await t.playFrom(loop ? loop.start : 4.1, { speed });
          const plan = e.debug.planAt(Infinity);
          const from = plan.ctx + 0.05;
          const seconds = 3.2;
          const rec = await t.record(['metronome'], from, seconds);
          const got = t.onsets(rec.data[0], rec.startFrame, 0.02, Math.round(0.1 * rec.sr));
          // Expected clicks from the plan, pass by pass through the loop.
          const exp: { frame: number; accent: boolean }[] = [];
          const len = loop ? loop.end - loop.start : 0;
          for (let pass = 0; pass < (loop ? 10 : 1); pass++) {
            const passStart = plan.ctx + (pass * len) / plan.rate;
            const s0 = pass === 0 ? plan.song : loop!.start;
            const s1 = loop ? loop.end : Infinity;
            for (const b of beats as number[]) {
              if (b < s0 || b >= s1) continue;
              const ct = passStart + (b - s0) / plan.rate;
              if (ct >= from && ct < from + seconds - 0.05)
                exp.push({ frame: Math.round(ct * rec.sr), accent: (downbeats as number[]).some((d) => Math.abs(d - b) < 1e-6) });
            }
          }
          e.pause();
          e.setLoopEnabled(false);
          e.setMetronome({ enabled: false });
          return { got, exp, sr: rec.sr };
        },
        { speed, loop, beats: fixture.song.beats, downbeats: fixture.song.downbeats },
      );
      const errs = r.exp.map((x: any, i: number) => (r.got[i] ? (r.got[i].frame - x.frame) / r.sr : NaN));
      console.log(`metronome @${speed}×${loop ? ' (loop)' : ''}: ${r.got.length} clicks, errors ${errs.map((v: number) => (v * 1000).toFixed(2)).join(' ')} ms, peaks ${r.got.map((g: any) => g.peak.toFixed(2)).join(' ')}, accents ${r.exp.map((x: any) => (x.accent ? 'A' : '-')).join('')}`);
      expect(r.got.length).toBe(r.exp.length);
      for (const v of errs) expect(Math.abs(v)).toBeLessThan(0.0005);
      // Accented downbeats are louder.
      r.exp.forEach((x: any, i: number) => {
        if (x.accent) expect(r.got[i].peak).toBeGreaterThan(0.8);
        else expect(r.got[i].peak).toBeLessThan(0.7);
      });
    }
    expect(errors).toEqual([]);
  });

  test('count-in plays a bar of clicks that leads into the song', async ({ page }) => {
    const errors: string[] = [];
    await setupPage(page, errors);
    await loadSong(page);
    const r = await page.evaluate(async () => {
      const t = (window as any).__t;
      const e = t.e();
      e.setMetronome({ enabled: false, volume: 1, countInBars: 1 });
      e.seek(6.0); // beat index 10: the third beat of its bar
      const ctx = e.debug.context();
      const pressedAt = ctx.currentTime;
      await e.play();
      const st = e.getState();
      const plan = e.debug.planAt(Infinity);
      const holding = e.getTime();
      const rec = await t.record(['metronome'], ctx.currentTime + 0.02, plan.ctx - ctx.currentTime + 0.2);
      const clicks = t.onsets(rec.data[0], rec.startFrame, 0.02, Math.round(0.1 * rec.sr));
      await t.waitFor(() => !e.getState().countingIn, 5000);
      const after = e.getTime();
      e.pause();
      e.setMetronome({ countInBars: 0 });
      return { countingIn: st.countingIn, playing: st.playing, holding, after, planCtx: plan.ctx, planSong: plan.song, pressedAt, clicks, sr: rec.sr };
    });
    const beat = 60 / fixture.song.bpm;
    const times = r.clicks.map((c: any) => c.frame / r.sr);
    console.log(
      `count-in: clicks at +${times.map((x: number) => (x - r.pressedAt).toFixed(3)).join(', ')} s; song starts +${(r.planCtx - r.pressedAt).toFixed(3)} s`,
    );
    expect(r.countingIn).toBe(true);
    expect(r.playing).toBe(true);
    expect(r.holding).toBeCloseTo(6, 6);
    expect(r.planSong).toBeCloseTo(6, 6);
    expect(r.after).toBeGreaterThanOrEqual(6);
    expect(times.length).toBe(4);
    for (let i = 1; i < times.length; i++) expect(Math.abs(times[i] - times[i - 1] - beat)).toBeLessThan(0.0005);
    // The song (a beat at 6.0) starts exactly one beat after the last click.
    expect(Math.abs(r.planCtx - times[3] - beat)).toBeLessThan(0.0005);
    // Bar structure continues: beat 10 is the 3rd beat of its bar, so the count-in goes "3, 4, 1, 2" and
    // only its 3rd click is the accented downbeat.
    expect(r.clicks.map((c: any) => c.peak > 0.8)).toEqual([false, false, true, false]);
    expect(errors).toEqual([]);
  });

  test('guide tone plays the melody transposed with the song; transpose shifts the music', async ({ page }) => {
    const errors: string[] = [];
    await setupPage(page, errors);
    await loadSong(page);
    const note = fixture.song.melody.find((n) => n.start_s > 2 && n.end_s - n.start_s > 0.4)!;
    for (const transpose of [0, 3, 12]) {
      const r = await page.evaluate(
        async ({ note, transpose }) => {
          const t = (window as any).__t;
          const e = t.e();
          e.setGuide({ enabled: true, volume: 1 });
          await t.playFrom(note.start_s - 0.3, { transpose, source: 'stems' });
          const a = t.ctxForSong(note.start_s + 0.15);
          const b = t.ctxForSong(note.end_s - 0.1);
          const rec = await t.record(['guide', 'vocals'], a, b - a);
          const n = rec.data[0].length;
          const res = { guide: t.zcFreq(rec.data[0], 0, n, rec.sr), vocals: t.zcFreq(rec.data[1], 0, n, rec.sr) };
          e.pause();
          e.setGuide({ enabled: false });
          return res;
        },
        { note, transpose },
      );
      const want = 440 * Math.pow(2, (note.midi + transpose - 69) / 12);
      console.log(`transpose ${transpose}: guide ${r.guide.toFixed(1)} Hz, vocals stem ${r.vocals.toFixed(1)} Hz, expected ${want.toFixed(1)} Hz`);
      expect(Math.abs(r.guide / want - 1)).toBeLessThan(0.01);
      expect(Math.abs(r.vocals / want - 1)).toBeLessThan(0.03);
    }
    expect(errors).toEqual([]);
  });

  test('mute and solo gate the stems like a DAW (mute wins over solo)', async ({ page }) => {
    const errors: string[] = [];
    await setupPage(page, errors);
    await loadSong(page);
    const r = await page.evaluate(async () => {
      const t = (window as any).__t;
      const e = t.e();
      await t.playFrom(8, { source: 'stems' });
      const level = async () => {
        await t.sleep(120);
        // 1.3 s: longer than any rest in the synthetic melody (one beat in four is silent).
        const rec = await t.record(['vocals', 'drums', 'bass'], e.debug.context().currentTime + 0.05, 1.3);
        return rec.data.map((d: Float32Array) => d.reduce((m: number, v: number) => Math.max(m, Math.abs(v)), 0));
      };
      const out: Record<string, number[]> = {};
      out.all = await level();
      e.setStem('vocals', { solo: true });
      out.soloVocals = await level();
      e.setStem('drums', { solo: true });
      out.soloVocalsDrums = await level();
      e.setStem('drums', { muted: true });
      out.soloBothMuteDrums = await level();
      e.setStem('vocals', { solo: false });
      e.setStem('drums', { solo: false, muted: false });
      out.reset = await level();
      e.pause();
      return out;
    });
    const on = (v: number) => v > 0.01;
    expect(r.all.map(on)).toEqual([true, true, true]);
    expect(r.soloVocals.map(on)).toEqual([true, false, false]);
    expect(r.soloVocalsDrums.map(on)).toEqual([true, true, false]);
    expect(r.soloBothMuteDrums.map(on)).toEqual([true, false, false]);
    expect(r.reset.map(on)).toEqual([true, true, true]);
    expect(errors).toEqual([]);
  });

  test('seek and transpose while play() is still preparing the stretcher apply when it starts', async ({ page }) => {
    const errors: string[] = [];
    await setupPage(page, errors);
    await loadSong(page);
    const r = await page.evaluate(async () => {
      const t = (window as any).__t;
      const e = t.e();
      e.setSource('stems');
      e.setSpeed(0.75);
      e.seek(5);
      const playing = e.play(); // first stretch use: uploads 6 stems to the processor
      await t.sleep(0);
      const pendingState = e.getState().playing;
      e.seek(20);
      e.setTranspose(2);
      const heldAt = e.getTime();
      await playing;
      const plan = e.debug.planAt(Infinity);
      // Wait on the audio clock (not the wall clock, which a loaded machine can outrun).
      await t.waitFor(() => e.debug.audibleTime() > plan.ctx + 0.4, 10000);
      const later = e.getTime();
      const audible = e.debug.audibleTime();
      e.pause();
      return { pendingState, heldAt, plan, later, audible };
    });
    expect(r.pendingState).toBe(true);
    expect(r.heldAt).toBe(20);
    expect(r.plan).toMatchObject({ song: 20, rate: 0.75, semitones: 2, mode: 'stretch', source: 'stems', playing: true });
    // Playing from 20 at 0.75× since the plan's start.
    expect(r.later).toBeGreaterThan(20.25);
    expect(Math.abs(r.later - (20 + (r.audible - r.plan.ctx) * 0.75))).toBeLessThan(0.005);
    expect(errors).toEqual([]);
  });

  test('stems added later join playback; loading another song aborts the previous one', async ({ page }) => {
    const errors: string[] = [];
    const aborted: string[] = [];
    page.on('requestfailed', (r) => aborted.push(new URL(r.url()).pathname));
    await setupPage(page, errors);
    // A slow song "other": its mix download is still running when "test" is loaded.
    await page.route(
      (u) => u.pathname.startsWith('/api/songs/other/'),
      async (route) => {
        await new Promise((r) => setTimeout(r, 2000));
        await route.fulfill({ status: 200, contentType: 'audio/wav', body: fixture.files.get('mix')! }).catch(() => {});
      },
    );
    const r = await page.evaluate(
      async ({ beats, downbeats, duration }) => {
        const t = (window as any).__t;
        const e = t.e();
        const first = e.load('other', { stems: ['vocals'], duration });
        await t.sleep(200);
        await e.load('test', { stems: [], duration });
        await first;
        const afterSwitch = { songId: e.getState().songId, loaded: e.getState().loaded, stems: e.getState().availableStems };
        e.setBeatGrid(beats, downbeats);
        // Play the stems source before any stem exists: the mix plays until they are all decoded.
        await t.playFrom(5, { source: 'stems' });
        const before = e.debug.planAt(Infinity).source;
        await e.addStems(['vocals', 'bass']);
        await t.waitFor(() => e.debug.planAt(e.debug.context().currentTime).source === 'stems', 5000);
        const rec = await t.record(['vocals', 'bass', 'mix'], e.debug.context().currentTime + 0.1, 1.3);
        const peak = (d: Float32Array) => d.reduce((m: number, v: number) => Math.max(m, Math.abs(v)), 0);
        e.pause();
        return { afterSwitch, before, state: e.getState(), levels: rec.data.map(peak) };
      },
      { beats: fixture.song.beats, downbeats: fixture.song.downbeats, duration: fixture.song.duration },
    );
    expect(r.afterSwitch).toEqual({ songId: 'test', loaded: true, stems: [] });
    expect(aborted.some((p) => p.startsWith('/api/songs/other/'))).toBe(true);
    expect(r.before).toBe('mix');
    expect(r.state.availableStems).toEqual(['vocals', 'bass']);
    expect(r.state.pendingStems).toEqual([]);
    // Now the stems play and the mix strip is silent.
    expect(r.levels[0]).toBeGreaterThan(0.01);
    expect(r.levels[1]).toBeGreaterThan(0.01);
    expect(r.levels[2]).toBe(0);

    // A further stem arriving while stems play (direct, then stretched): it joins, the
    // stems keep playing meanwhile (no fallback to the mix), and mutes stay applied.
    for (const [speed, stem] of [[1, 'drums'], [0.75, 'guitar']] as const) {
      const r2 = await page.evaluate(
        async ({ speed, stem }) => {
          const t = (window as any).__t;
          const e = t.e();
          await t.playFrom(6, { speed, source: 'stems' });
          e.setStem('bass', { muted: true });
          await t.sleep(300);
          const peak = (d: Float32Array) => d.reduce((m: number, v: number) => Math.max(m, Math.abs(v)), 0);
          const adding = e.addStems([stem]);
          const during = await t.record(['vocals', 'bass', 'mix'], e.debug.context().currentTime + 0.05, 0.25);
          await adding;
          await t.waitFor(() => e.debug.planAt(e.debug.context().currentTime).tracks.includes(stem), 8000);
          await t.sleep(200);
          const after = await t.record(['vocals', 'bass', 'mix', stem], e.debug.context().currentTime + 0.05, 1.3);
          const plan = e.debug.planAt(Infinity);
          e.setStem('bass', { muted: false });
          e.pause();
          return { during: during.data.map(peak), after: after.data.map(peak), plan };
        },
        { speed, stem },
      );
      expect(r2.plan.mode).toBe(speed === 1 ? 'direct' : 'stretch');
      expect(r2.plan.source).toBe('stems');
      expect(r2.during[2]).toBe(0); // the mix never takes over
      expect(r2.during[1]).toBe(0); // bass stays muted
      expect(r2.after[0]).toBeGreaterThan(0.01);
      expect(r2.after[1]).toBe(0);
      expect(r2.after[2]).toBe(0);
      expect(r2.after[3]).toBeGreaterThan(0.01);
    }
    expect(errors).toEqual([]);
  });

  test('switching source, speed and transpose while playing keeps the clock continuous and the audio running', async ({ page }) => {
    const errors: string[] = [];
    await setupPage(page, errors);
    await loadSong(page);
    const r = await page.evaluate(async () => {
      const t = (window as any).__t;
      const e = t.e();
      await t.playFrom(4, { source: 'mix' });
      await t.sleep(300);
      const ctx = e.debug.context();
      const recP = t.record(['master'], ctx.currentTime + 0.1, 3.8);
      const steps: Array<[number, () => void]> = [
        [400, () => e.setSource('stems')],
        [900, () => e.setSpeed(0.8)],
        [1400, () => e.setSource('mix')],
        [1900, () => e.setSpeed(1)],
        [2400, () => e.setTranspose(2)],
        [2900, () => e.setTranspose(0)],
        [3300, () => e.setSource('stems')],
      ];
      const samples: { w: number; s: number }[] = [];
      const t0 = performance.now();
      let k = 0;
      while (performance.now() - t0 < 3900) {
        await new Promise((r) => requestAnimationFrame(r));
        const el = performance.now() - t0;
        while (k < steps.length && el >= steps[k][0]) steps[k++][1]();
        samples.push({ w: performance.now() / 1000, s: e.getTime() });
      }
      const rec = await recP;
      e.pause();
      let maxBack = 0;
      let maxJump = 0;
      for (let i = 1; i < samples.length; i++) {
        const ds = samples[i].s - samples[i - 1].s;
        const dw = samples[i].w - samples[i - 1].w;
        maxBack = Math.max(maxBack, -ds);
        maxJump = Math.max(maxJump, ds - dw);
      }
      // The audio never drops out: RMS over 10 ms windows. The synthetic song's own quietest
      // 10 ms (just before some beats) is ~0.0033 with or without transitions, and a 20 ms
      // crossfade can dip ~3 dB, so the floor sits well below that: a dropout is near-silence.
      const d = rec.data[0];
      const win = Math.round(0.01 * rec.sr);
      let minRms = Infinity;
      for (let i = 0; i + win <= d.length; i += win) {
        let sum = 0;
        for (let j = i; j < i + win; j++) sum += d[j] * d[j];
        minRms = Math.min(minRms, Math.sqrt(sum / win));
      }
      return { maxBack, maxJump, minRms };
    });
    console.log(`continuity: max backwards ${r.maxBack} s, max jump ${r.maxJump.toFixed(4)} s, min 10 ms RMS ${r.minRms.toFixed(4)}`);
    expect(r.maxBack).toBe(0);
    expect(r.maxJump).toBeLessThan(0.02);
    expect(r.minRms).toBeGreaterThan(0.001);
    expect(errors).toEqual([]);
  });
});
