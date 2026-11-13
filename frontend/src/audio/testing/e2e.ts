/**
 * Node-side helpers for the audio module's Playwright specs (e2e/audio-*.spec.ts):
 * synthetic song files, routing of the backend API, the harness page, and
 * page-side recorder / analysis helpers (window.__t). Not part of the app.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';
import { RECORDER_WORKLET_SOURCE, encodeWav, synthSong, type SynthSong } from './fixtures';

export const STEMS = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'];
/** The audio module's own page (engine + its three panels), independent of the app shell. */
export const HARNESS = '/src/audio/testing/harness.html';
/** Generated WAVs live in the project cache (never /tmp: see CLAUDE.md). */
const CACHE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.cache/audio-e2e');

export interface TestSong {
  song: SynthSong;
  /** WAV bytes by name ('mix' or a stem). */
  files: Map<string, Buffer>;
}

/** Synthesize a song and its stems as 16-bit WAVs (cached on disk by duration and stem set). */
export function prepareSong(duration: number, stems: string[] = STEMS): TestSong {
  const song = synthSong({ duration, stems });
  const dir = resolve(CACHE, `${duration}s-${stems.join('-')}`);
  mkdirSync(dir, { recursive: true });
  const files = new Map<string, Buffer>();
  const write = (name: string, chans: Float32Array[]) => {
    const path = resolve(dir, `${name}.wav`);
    if (!existsSync(path)) writeFileSync(path, encodeWav(chans, song.sampleRate));
    files.set(name, readFileSync(path));
  };
  write('mix', song.mix);
  for (const s of stems) write(s, song.stems[s]);
  return { song, files };
}

/** Route the backend API (an empty library, the WAVs as song "test") and open the harness. */
export async function setupPage(page: Page, files: Map<string, Buffer>, errors: string[], path = HARNESS) {
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  // Match by pathname: a '**/api/**' glob would also catch the Vite module /src/api/client.ts.
  await page.route(
    (u) => u.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url());
      const m = url.pathname.match(/^\/api\/songs\/test\/audio\/(?:stems\/)?([a-z]+)$/);
      if (m && files.has(m[1])) {
        await route.fulfill({ status: 200, contentType: 'audio/wav', body: files.get(m[1])! });
      } else if (url.pathname === '/api/songs') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      } else {
        await route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"not found"}' });
      }
    },
  );
  await page.goto(path);
  await page.waitForFunction(() => !!(window as any).__overtone?.engine);
  await installHelpers(page);
}

/** Load the synthetic song (mix + stems) and push the beat grid and melody. */
export async function loadSong(page: Page, song: SynthSong, stems = STEMS) {
  await page.evaluate(
    async ({ stems, beats, downbeats, melody, duration }) => {
      const e = (window as any).__overtone.engine;
      await e.load('test', { stems, duration });
      e.setBeatGrid(beats, downbeats);
      e.setGuideNotes(melody);
      const t0 = performance.now();
      while (e.getState().pendingStems.length && performance.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 50));
      await (window as any).__t.ensureRecorder();
    },
    { stems, beats: song.beats, downbeats: song.downbeats, melody: song.melody, duration: song.duration },
  );
  const st = await page.evaluate(() => (window as any).__overtone.engine.getState());
  expect(st.loaded).toBe(true);
  expect(st.error).toBeNull();
  expect(st.availableStems).toEqual(stems);
}

/** Page-side helpers: a frame-exact recorder and peak/onset/frequency finders. */
async function installHelpers(page: Page) {
  await page.evaluate((src) => {
    const w = window as any;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    w.__t = {
      sleep,
      e: () => w.__overtone.engine,
      async waitFor(pred: () => boolean, ms = 10000) {
        const t0 = performance.now();
        while (!pred()) {
          if (performance.now() - t0 > ms) throw new Error('waitFor timed out');
          await sleep(10);
        }
      },
      /** Load the recorder worklet into the engine's context (once). */
      async ensureRecorder() {
        if (w.__t.loaded) return;
        const ctx: AudioContext = w.__overtone.engine.getContext();
        await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
        w.__t.loaded = true;
      },
      /** Record channel 0 of each named tap from context time `from` for `seconds`. */
      async record(names: string[], from: number, seconds: number) {
        const e = w.__overtone.engine;
        const ctx: AudioContext = e.debug.context();
        await w.__t.ensureRecorder();
        const nodes: AudioNode[] = names.map((n) =>
          n === 'master' ? e.debug.masterOutput() : n === 'metronome' || n === 'guide' ? e.debug.busOutput(n) : e.debug.trackOutput(n),
        );
        const rec = new AudioWorkletNode(ctx, 'ot-recorder', { numberOfInputs: nodes.length, numberOfOutputs: 1, outputChannelCount: [1] });
        const sink = ctx.createGain();
        sink.gain.value = 0;
        rec.connect(sink);
        sink.connect(ctx.destination);
        nodes.forEach((n, i) => n.connect(rec, 0, i));
        const sr = ctx.sampleRate;
        const startFrame = Math.round(from * sr);
        if (startFrame < Math.round(ctx.currentTime * sr) + 256) throw new Error('recording would start in the past');
        const res: any = await new Promise((resolve) => {
          rec.port.onmessage = (ev) => resolve(ev.data);
          rec.port.postMessage({ cmd: 'arm', from: startFrame, frames: Math.round(seconds * sr) });
        });
        nodes.forEach((n) => n.disconnect(rec));
        rec.disconnect();
        sink.disconnect();
        return { startFrame, sr, data: res.data as Float32Array[] };
      },
      /** Absolute frame of the largest |sample| within ±radius frames of `frame`. */
      peakNear(data: Float32Array, startFrame: number, frame: number, radius: number) {
        let best = -1;
        let bv = 0;
        const a = Math.max(0, frame - radius - startFrame);
        const b = Math.min(data.length, frame + radius - startFrame);
        for (let i = a; i < b; i++) {
          const v = Math.abs(data[i]);
          if (v > bv) {
            bv = v;
            best = i;
          }
        }
        return { frame: best + startFrame, value: bv };
      },
      /** Onsets: first sample above `thr` after at least `gap` frames below it (with the peak that follows). */
      onsets(data: Float32Array, startFrame: number, thr: number, gap: number) {
        const out: { frame: number; peak: number }[] = [];
        let quiet = gap;
        for (let i = 0; i < data.length; i++) {
          const v = Math.abs(data[i]);
          if (v > thr) {
            if (quiet >= gap) out.push({ frame: i + startFrame, peak: 0 });
            if (out.length && v > out[out.length - 1].peak) out[out.length - 1].peak = v;
            quiet = 0;
          } else quiet++;
        }
        return out;
      },
      /** Frequency from rising zero crossings (sub-sample interpolated) in data[a, b). */
      zcFreq(data: Float32Array, a: number, b: number, sr: number) {
        let first = -1;
        let last = -1;
        let n = 0;
        for (let i = a + 1; i < b; i++) {
          if (data[i - 1] < 0 && data[i] >= 0) {
            const x = i - 1 + data[i - 1] / (data[i - 1] - data[i]);
            if (first < 0) first = x;
            else n++;
            last = x;
          }
        }
        return n > 0 ? (n * sr) / (last - first) : 0;
      },
      /** Context time at which song position s is rendered, per the latest plan segment (no wrap). */
      ctxForSong(s: number) {
        const p = w.__overtone.engine.debug.planAt(Infinity);
        return p.ctx + (s - p.song) / p.rate;
      },
      /** Start playback from `pos` with the given settings; resolves once the start is committed. */
      async playFrom(pos: number, opts: { speed?: number; transpose?: number; source?: string } = {}) {
        const e = w.__overtone.engine;
        e.pause();
        if (opts.source) e.setSource(opts.source);
        e.setSpeed(opts.speed ?? 1);
        e.setTranspose(opts.transpose ?? 0);
        e.seek(pos);
        await e.play();
        await w.__t.waitFor(() => e.debug.planAt(Infinity).playing);
      },
    };
  }, RECORDER_WORKLET_SOURCE);
}

/** Sample getTime() against wall time while playing; least-squares slope (song s per wall s). */
export async function measureRate(page: Page, seconds: number): Promise<{ slope: number; monotonic: boolean; samples: number }> {
  return page.evaluate(async (seconds) => {
    const e = (window as any).__overtone.engine;
    const xs: number[] = [];
    const ys: number[] = [];
    let monotonic = true;
    let prev = -Infinity;
    const t0 = performance.now();
    while (performance.now() - t0 < seconds * 1000) {
      await new Promise((r) => requestAnimationFrame(r));
      const y = e.getTime();
      if (y < prev - 1e-9) monotonic = false;
      prev = y;
      xs.push(performance.now() / 1000);
      ys.push(y);
    }
    const n = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      num += (xs[i] - mx) * (ys[i] - my);
      den += (xs[i] - mx) ** 2;
    }
    return { slope: num / den, monotonic, samples: n };
  }, seconds);
}

export async function waitAudible(page: Page) {
  await page.waitForFunction(() => {
    const e = (window as any).__overtone.engine;
    return e.getState().playing && e.debug.planAt(e.debug.audibleTime()).playing;
  });
}

