/**
 * Canvas renderers for the timeline header (ruler + lanes) and the bar/beat grid.
 * All coordinates are css pixels; the CanvasLayer has already applied the DPR.
 */
import type { Bar } from '../../score/types';
import type { TimeFormat } from '../../state/view';
import { pxPerSecond, timeToX, type TimeView } from '../coords';
import { layoutBoxes, layoutWords, sectionColorKey, type HeaderLayout } from '../lanes';
import { font, stemColor, withAlpha, type Palette } from '../palette';
import { barRulerTicks, timeRulerTicks } from '../ruler';
import { lowerBound, type BeatGrid, type EditorScoreData } from '../scoreData';

/** Snap an x coordinate to the device pixel grid so 1 px lines stay sharp. */
export function crisp(x: number, dpr: number): number {
  return Math.round(x * dpr) / dpr;
}

const measureCache = new Map<string, number>();

/** ctx.measureText with a cache keyed by font + text (labels repeat a lot). */
export function measure(ctx: CanvasRenderingContext2D, text: string): number {
  const key = `${ctx.font}\u0000${text}`;
  let w = measureCache.get(key);
  if (w === undefined) {
    w = ctx.measureText(text).width;
    if (measureCache.size > 4000) measureCache.clear();
    measureCache.set(key, w);
  }
  return w;
}

export interface RulerParams {
  width: number;
  height: number;
  dpr: number;
  view: TimeView;
  format: TimeFormat;
  /** Score bars; the ruler shows bars:beats when the format is "bars" and bars exist. */
  bars: Bar[] | null;
  palette: Palette;
}

export function drawRuler(ctx: CanvasRenderingContext2D, p: RulerParams) {
  const { width, height, dpr, view, palette: c } = p;
  ctx.fillStyle = c.rulerBg;
  ctx.fillRect(0, 0, width, height);
  const useBars = p.format === 'bars' && !!p.bars && p.bars.length > 0;
  const ticks = useBars ? barRulerTicks(p.bars!, view, width) : timeRulerTicks(view, width);
  const lw = 1 / dpr;
  ctx.font = font(c, 10);
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  for (const tick of ticks) {
    const x = crisp(timeToX(tick.t, view, width), dpr);
    if (x < -40 || x > width + 1) continue;
    if (tick.major) {
      ctx.fillStyle = c.rulerText;
      ctx.fillRect(x, height - 9, Math.max(lw, 1), 9);
      if (tick.label) {
        ctx.fillStyle = c.rulerText;
        ctx.fillText(tick.label, x + 3, 4);
      }
    } else {
      ctx.fillStyle = c.borderStrong;
      ctx.fillRect(x, height - (tick.label ? 7 : 4), Math.max(lw, 1), tick.label ? 7 : 4);
      if (tick.label) {
        ctx.fillStyle = c.textFaint;
        ctx.fillText(tick.label, x + 3, 4);
      }
    }
  }
  ctx.fillStyle = c.border;
  ctx.fillRect(0, height - lw, width, lw);
}

export interface GridParams {
  width: number;
  top: number;
  height: number;
  dpr: number;
  view: TimeView;
  grid: BeatGrid;
  palette: Palette;
  /** Multiplies the grid colours' alpha (spectral display and clips use less). */
  alpha?: number;
}

/** Closest spacing (css px) of drawn beat lines and of drawn bar lines. */
export const MIN_BEAT_LINE_PX = 8;
export const MIN_BAR_LINE_PX = 16;

/**
 * Bar and beat lines. Beats are drawn only when they are at least
 * MIN_BEAT_LINE_PX apart; bar lines thin out (every 2nd, 4th… bar) to stay
 * MIN_BAR_LINE_PX apart, so a zoomed-out song is not covered in stripes.
 */
export function drawBeatGrid(ctx: CanvasRenderingContext2D, p: GridParams) {
  const { grid, view, width, dpr } = p;
  const n = grid.times.length;
  if (n < 2) return;
  const i0 = Math.max(0, lowerBound(grid.times, view.start) - 1);
  const i1 = Math.min(n, lowerBound(grid.times, view.end) + 1);
  if (i1 - i0 < 1) return;
  const pps = pxPerSecond(view, width);
  // Typical beat spacing around the view.
  const a = Math.max(0, Math.min(i0, n - 2));
  const b = Math.min(n - 1, Math.max(i1 - 1, a + 1));
  const beatPx = ((grid.times[b] - grid.times[a]) / (b - a)) * pps;
  const showBeats = beatPx >= MIN_BEAT_LINE_PX;
  // Beats per bar near the view, to know how dense bar lines are.
  let beatsPerBar = 4;
  for (let i = i0; i < i1; i++) {
    if (grid.downbeat[i]) {
      let j = i + 1;
      while (j < n && !grid.downbeat[j]) j++;
      if (j < n) beatsPerBar = j - i;
      break;
    }
  }
  const barPx = beatPx * beatsPerBar;
  let barEvery = 1;
  while (barPx * barEvery < MIN_BAR_LINE_PX && barEvery < 4096) barEvery *= 2;
  const alpha = p.alpha ?? 1;
  const beatColor = alpha === 1 ? p.palette.laneBeat : withAlpha(p.palette.laneBeat, alpha);
  const barColor = alpha === 1 ? p.palette.laneDownbeat : withAlpha(p.palette.laneDownbeat, alpha);
  const lw = Math.max(1 / dpr, 1);
  for (let i = i0; i < i1; i++) {
    const down = grid.downbeat[i] === 1;
    if (down) {
      if (grid.bar[i] % barEvery !== 0) continue;
      ctx.fillStyle = barColor;
    } else {
      if (!showBeats) continue;
      ctx.fillStyle = beatColor;
    }
    const x = crisp(timeToX(grid.times[i], view, width), dpr);
    if (x < 0 || x > width) continue;
    ctx.fillRect(x, p.top, lw, p.height);
  }
}

export interface LanesParams {
  width: number;
  dpr: number;
  layout: HeaderLayout;
  view: TimeView;
  data: EditorScoreData;
  palette: Palette;
  /** Indices of the section / chord / word under the playhead (-1 for none). */
  active: { section: number; chord: number; word: number };
  /** Draw bar lines through the lanes (beats lane toggle). */
  grid: BeatGrid | null;
}

export function drawLanes(ctx: CanvasRenderingContext2D, p: LanesParams) {
  const { width, view, data, palette: c, layout, dpr } = p;
  const toX = (t: number) => timeToX(t, view, width);
  const lw = 1 / dpr;
  for (const lane of layout.lanes) {
    const top = lane.top;
    const h = lane.height;
    ctx.fillStyle = c.bgInset;
    ctx.fillRect(0, top, width, h);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, width, h);
    ctx.clip();
    if (p.grid && lane.id !== 'sections') {
      drawBeatGrid(ctx, { width, top, height: h, dpr, view, grid: p.grid, palette: c, alpha: 0.45 });
    }
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const midY = top + h / 2 + 0.5;

    if (lane.id === 'sections') {
      ctx.font = font(c, 10.5, 600);
      const boxes = layoutBoxes(data.sections, view, width, toX, (s) => measure(ctx, s), 6);
      for (const box of boxes) {
        const span = data.sections[box.index];
        const color = stemColor(c, sectionColorKey(span.label));
        const active = box.index === p.active.section;
        ctx.fillStyle = withAlpha(color, active ? 0.5 : 0.32);
        ctx.fillRect(box.x0, top + 1, box.x1 - box.x0 - lw, h - 2);
        ctx.fillStyle = color;
        if (toX(span.start) >= 0) ctx.fillRect(box.x0, top + 1, 2, h - 2);
        if (box.text) {
          ctx.fillStyle = c.textStrong;
          ctx.fillText(box.text, box.textX, midY);
        }
      }
    } else if (lane.id === 'chords') {
      ctx.font = font(c, 11, 600);
      const boxes = layoutBoxes(data.chords, view, width, toX, (s) => measure(ctx, s), 3);
      for (const box of boxes) {
        const chord = data.chords[box.index];
        const active = box.index === p.active.chord;
        if (!chord.none) {
          ctx.fillStyle = active ? withAlpha(c.accent, 0.42) : c.laneChord;
          ctx.fillRect(box.x0 + lw, top + 2, Math.max(0, box.x1 - box.x0 - 2 * lw), h - 4);
        }
        if (box.text) {
          // Low-confidence chords are dimmer, so the user knows to double-check them.
          ctx.fillStyle = chord.none ? c.textFaint : chord.confidence < 0.5 ? c.textDim : c.laneChordText;
          ctx.fillText(box.text, box.textX, midY);
        }
      }
    } else {
      ctx.font = font(c, 10.5);
      const placed = layoutWords(data.words, view, width, toX, (s) => measure(ctx, s), 6);
      for (const w of placed) {
        const word = data.words[w.index];
        const active = w.index === p.active.word;
        ctx.fillStyle = active ? c.textStrong : word.confidence < 0.5 ? c.textDim : c.text;
        ctx.fillText(w.text, w.x + 2, midY);
        if (active) {
          ctx.fillStyle = c.accent;
          ctx.fillRect(w.x + 2, top + h - 3, w.width, 2);
        }
      }
    }
    ctx.restore();
    ctx.fillStyle = c.border;
    ctx.fillRect(0, top + h - lw, width, lw);
  }
}
