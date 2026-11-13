/**
 * Canvas renderers for audio: the stereo waveform with its dB scale, multitrack
 * clips, and the whole-song overview strip.
 *
 * Waveforms are computed per device-pixel column from the peak pyramid
 * (peaks.ts) and filled as one path, so a full-width redraw costs a few
 * thousand rects and no per-sample work.
 */
import { timeToX, type TimeView } from '../coords';
import { font, withAlpha, type Palette } from '../palette';
import { computeColumns, MONO, type PeakData } from '../peaks';
import type { BeatGrid } from '../scoreData';
import { crisp, drawBeatGrid } from './timeline';

// Reused column buffers (renderers run one at a time on the main thread).
let colMin = new Float32Array(4096);
let colMax = new Float32Array(4096);

function ensureColumns(n: number) {
  if (colMin.length < n) {
    colMin = new Float32Array(Math.ceil(n * 1.25));
    colMax = new Float32Array(Math.ceil(n * 1.25));
  }
}

/**
 * Fill the min/max envelope of one channel between x = 0 and `width` (css px)
 * in a band [top, top + height]. Works in device pixels for crisp columns.
 */
export function fillEnvelope(
  ctx: CanvasRenderingContext2D,
  peaks: PeakData,
  channel: number,
  view: TimeView,
  width: number,
  top: number,
  height: number,
  dpr: number,
  color: string,
  /** 0..1 of the half-height that full scale reaches (1 = touches the edges). */
  scale = 1,
) {
  const cols = Math.max(1, Math.round(width * dpr));
  const span = view.end - view.start;
  if (!(span > 0) || height <= 0) return;
  ensureColumns(cols);
  computeColumns(peaks, channel, view.start, span / cols, cols, colMin, colMax);
  const yc = (top + height / 2) * dpr;
  const amp = Math.max(0, (height / 2) * dpr - 1) * scale;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.beginPath();
  for (let i = 0; i < cols; i++) {
    const mx = colMax[i];
    const mn = colMin[i];
    if (mx !== mx || mn !== mn) continue; // NaN: no audio here
    const y0 = Math.floor(yc - mx * amp);
    const y1 = Math.ceil(yc - mn * amp);
    ctx.rect(i, y0, 1, Math.max(1, y1 - y0));
  }
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

/** A dim status line centred at (cx, cy). */
export function drawMessage(ctx: CanvasRenderingContext2D, text: string, cx: number, cy: number, palette: Palette) {
  ctx.font = font(palette, 11);
  ctx.fillStyle = palette.textDim;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, cx, cy);
  ctx.textAlign = 'left';
}

export interface WaveformParams {
  width: number;
  height: number;
  dpr: number;
  view: TimeView;
  peaks: PeakData | null;
  /** Shown instead of the waveform when there is no data. */
  message: string | null;
  grid: BeatGrid | null;
  palette: Palette;
}

/** Number of channel rows a waveform shows (mono or stereo). */
export function waveChannels(peaks: PeakData | null): number {
  return peaks ? Math.min(2, Math.max(1, peaks.channels)) : 2;
}

export function drawWaveform(ctx: CanvasRenderingContext2D, p: WaveformParams) {
  const { width, height, dpr, view, peaks, palette: c } = p;
  ctx.fillStyle = c.editorBg;
  ctx.fillRect(0, 0, width, height);
  if (p.grid) drawBeatGrid(ctx, { width, top: 0, height, dpr, view, grid: p.grid, palette: c, alpha: 0.7 });
  const channels = waveChannels(peaks);
  const chH = height / channels;
  const lw = 1 / dpr;
  for (let ch = 0; ch < channels; ch++) {
    const top = ch * chH;
    ctx.fillStyle = c.waveCenter;
    ctx.fillRect(0, crisp(top + chH / 2, dpr), width, lw);
    if (peaks) fillEnvelope(ctx, peaks, ch, view, width, top + 2, chH - 4, dpr, c.wave);
    if (ch > 0) {
      ctx.fillStyle = c.border;
      ctx.fillRect(0, crisp(top, dpr), width, Math.max(lw, 1));
    }
  }
  if (!peaks && p.message) drawMessage(ctx, p.message, width / 2, height / 2, c);
}

const DB_CANDIDATES = [-3, -6, -12, -9, -18, -24, -15, -21, -30, -36, -1, -2, -4, -5, -7, -8, -10, -48];

/** dB labels for one channel half-height, loudest first, at least `minGap` px apart. */
export function dbLabels(halfHeight: number, minGap = 11): { db: number; offset: number }[] {
  const placed: { db: number; offset: number }[] = [];
  for (const db of DB_CANDIDATES) {
    const offset = 10 ** (db / 20) * halfHeight;
    if (offset < minGap || offset > halfHeight - 4) continue;
    if (placed.every((q) => Math.abs(q.offset - offset) >= minGap)) placed.push({ db, offset });
  }
  return placed.sort((a, b) => b.offset - a.offset);
}

/** The right-hand amplitude scale of a waveform band, labelled in dB. */
export function drawDbScale(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  channels: number,
  dpr: number,
  palette: Palette,
) {
  const c = palette;
  ctx.fillStyle = c.bgPanelAlt;
  ctx.fillRect(0, 0, width, height);
  ctx.font = font(c, 9.5);
  ctx.textBaseline = 'middle';
  const chH = height / Math.max(1, channels);
  const lw = 1 / dpr;
  for (let ch = 0; ch < channels; ch++) {
    const top = ch * chH;
    const centre = top + chH / 2;
    const half = chH / 2 - 3;
    const labels = dbLabels(half);
    ctx.fillStyle = c.scaleText;
    ctx.textAlign = 'right';
    for (const l of labels) {
      for (const y of [centre - l.offset, centre + l.offset]) {
        ctx.fillRect(0, crisp(y, dpr), 4, lw);
        ctx.fillText(String(l.db), width - 12, y);
      }
    }
    if (half > 20) {
      ctx.fillRect(0, crisp(centre, dpr), 4, lw);
      ctx.fillText('-∞', width - 12, centre);
    }
    // Channel letter on the far right, like a pro editor.
    if (channels > 1) {
      ctx.textAlign = 'center';
      ctx.fillStyle = c.textDim;
      ctx.font = font(c, 9.5, 600);
      ctx.fillText(ch === 0 ? 'L' : 'R', width - 5, centre);
      ctx.font = font(c, 9.5);
    }
    if (ch > 0) {
      ctx.fillStyle = c.border;
      ctx.fillRect(0, crisp(top, dpr), width, Math.max(lw, 1));
    }
  }
  ctx.textAlign = 'left';
  ctx.fillStyle = c.textDim;
  ctx.textBaseline = 'top';
  ctx.fillText('dB', 6, 2);
  ctx.fillStyle = c.border;
  ctx.fillRect(0, 0, lw, height);
}

export interface ClipParams {
  width: number;
  height: number;
  dpr: number;
  view: TimeView;
  duration: number;
  peaks: PeakData | null;
  message: string | null;
  title: string;
  color: string;
  /** Muted, or silenced because another track is soloed. */
  silent: boolean;
  grid: BeatGrid | null;
  palette: Palette;
}

const CLIP_HEADER = 15;

/** One multitrack lane: a clip spanning the whole song with its waveform. */
export function drawClip(ctx: CanvasRenderingContext2D, p: ClipParams) {
  const { width, height, dpr, view, palette: c } = p;
  ctx.fillStyle = c.bgPanel;
  ctx.fillRect(0, 0, width, height);
  const x0 = Math.max(0, timeToX(0, view, width));
  const x1 = Math.min(width, timeToX(p.duration, view, width));
  if (x1 - x0 >= 1 && p.duration > 0) {
    const top = 1;
    const h = height - 2;
    const color = p.silent ? c.textFaint : p.color;
    ctx.fillStyle = withAlpha(color, p.silent ? 0.14 : 0.26);
    ctx.fillRect(x0, top, x1 - x0, h);
    ctx.fillStyle = withAlpha(color, p.silent ? 0.22 : 0.42);
    ctx.fillRect(x0, top, x1 - x0, CLIP_HEADER);
    ctx.fillStyle = withAlpha(color, 0.75);
    ctx.fillRect(x0, top + h - 1 / dpr, x1 - x0, 1 / dpr);
    if (p.grid) {
      drawBeatGrid(ctx, { width, top: top + CLIP_HEADER, height: h - CLIP_HEADER, dpr, view, grid: p.grid, palette: c, alpha: 0.45 });
    }
    const bodyTop = top + CLIP_HEADER + 1;
    const bodyH = h - CLIP_HEADER - 2;
    if (p.peaks && bodyH > 4) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, bodyTop, x1 - x0, bodyH);
      ctx.clip();
      fillEnvelope(ctx, p.peaks, MONO, view, width, bodyTop, bodyH, dpr, p.silent ? withAlpha(color, 0.6) : color, 0.98);
      ctx.restore();
    } else if (p.message) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, bodyTop, x1 - x0, bodyH);
      ctx.clip();
      drawMessage(ctx, p.message, (x0 + x1) / 2, bodyTop + bodyH / 2, c);
      ctx.restore();
    }
    // Clip name, kept visible at the left edge while scrolling.
    ctx.font = font(c, 10.5, 600);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = p.silent ? c.textDim : c.textStrong;
    ctx.fillText(p.title, x0 + 6, top + CLIP_HEADER / 2 + 0.5);
  }
}

export interface OverviewParams {
  width: number;
  height: number;
  dpr: number;
  duration: number;
  view: TimeView;
  /** The mix (waveform mode, or multitrack before stems exist). */
  mix: PeakData | null;
  /** Stem envelopes for multitrack mode, top to bottom. */
  stems: { color: string; peaks: PeakData }[] | null;
  palette: Palette;
}

/** Whole-song navigator: mini waveform plus the visible window. */
export function drawOverview(ctx: CanvasRenderingContext2D, p: OverviewParams) {
  const { width, height, dpr, duration, palette: c } = p;
  ctx.fillStyle = c.bgInset;
  ctx.fillRect(0, 0, width, height);
  if (!(duration > 0)) return;
  const full: TimeView = { start: 0, end: duration };
  const x0 = timeToX(p.view.start, full, width);
  const x1 = timeToX(p.view.end, full, width);

  const drawWaves = (bright: boolean) => {
    if (p.stems && p.stems.length) {
      const rowH = (height - 4) / p.stems.length;
      p.stems.forEach((s, i) => {
        fillEnvelope(ctx, s.peaks, MONO, full, width, 2 + i * rowH, rowH, dpr, withAlpha(s.color, bright ? 1 : 0.55));
      });
    } else if (p.mix) {
      fillEnvelope(ctx, p.mix, MONO, full, width, 2, height - 4, dpr, bright ? c.wave : c.waveDim);
    }
  };

  drawWaves(false);
  // The visible window: lighter background and the full-brightness waveform inside it.
  ctx.fillStyle = c.selection;
  ctx.fillRect(x0, 0, Math.max(2, x1 - x0), height);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, 0, Math.max(2, x1 - x0), height);
  ctx.clip();
  drawWaves(true);
  ctx.restore();
  ctx.strokeStyle = c.selectionEdge;
  ctx.lineWidth = 1;
  const sx0 = crisp(x0, dpr) + 0.5 / dpr;
  const sx1 = crisp(Math.max(x0 + 2, x1), dpr) - 0.5 / dpr;
  ctx.strokeRect(sx0, 0.5, Math.max(1, sx1 - sx0), height - 1);
}
