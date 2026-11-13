/**
 * Sheet cursor geometry: where the playback cursor goes for a song time.
 *
 * After each render the Sheet panel reads alphaTab's bounds lookup into a
 * plain `SheetGeometry` (one entry per bar: its box and the x position of
 * every beat start). The cursor for a time t is then: time → tick (score
 * tempo map) → bar + offset → interpolate between the surrounding beats.
 * Pure functions, unit-tested without alphaTab.
 */
import type { Bar } from '../../score/types';
import type { TimeMap } from '../../score/timemap';

export interface BeatX {
  /** Offset from the bar start, in score ticks (PPQ 480). */
  offset: number;
  /** x of the beat's note heads, in sheet pixels. */
  x: number;
}

export interface BarGeom {
  index: number;
  /** Box of the bar across all staves of its system, in sheet pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Beat starts sorted by offset (unique offsets). */
  beats: BeatX[];
  /** Index of the system (line) the bar is on. */
  system: number;
}

export interface SheetGeometry {
  bars: (BarGeom | undefined)[];
  /** Total rendered size. */
  width: number;
  height: number;
}

export interface CursorPos {
  bar: number;
  /** Cursor line x. */
  x: number;
  /** The bar's box (for the highlight). */
  box: { x: number; y: number; w: number; h: number };
  system: number;
}

/** Merge beat starts from all staves of a bar: one x per offset (the leftmost). */
export function mergeBeats(beats: BeatX[]): BeatX[] {
  const byOffset = new Map<number, number>();
  for (const b of beats) {
    const prev = byOffset.get(b.offset);
    if (prev === undefined || b.x < prev) byOffset.set(b.offset, b.x);
  }
  const out = [...byOffset.entries()].map(([offset, x]) => ({ offset, x })).sort((a, b) => a.offset - b.offset);
  // x must not go backwards (beats of different staves can disagree by a pixel or two).
  for (let i = 1; i < out.length; i++) if (out[i].x < out[i - 1].x) out[i].x = out[i - 1].x;
  return out;
}

/** Cursor position for a song time, or null when there is nothing to show. */
export function cursorAt(geometry: SheetGeometry, bars: Bar[], tm: TimeMap, seconds: number): CursorPos | null {
  if (bars.length === 0 || geometry.bars.length === 0) return null;
  const tick = tm.secondsToTick(seconds);
  const bi = tm.barAtTick(Math.max(0, tick));
  const geom = geometry.bars[bi];
  if (!geom) return null;
  const bar = bars[bi];
  const offset = Math.min(Math.max(0, tick - bar.tick), bar.ticks);
  const box = { x: geom.x, y: geom.y, w: geom.w, h: geom.h };
  const beats = geom.beats;
  if (beats.length === 0) return { bar: bi, x: geom.x + 4, box, system: geom.system };
  // Before the first beat: sit on it.
  if (offset <= beats[0].offset) return { bar: bi, x: beats[0].x, box, system: geom.system };
  let k = 0;
  while (k + 1 < beats.length && beats[k + 1].offset <= offset) k++;
  const a = beats[k];
  const nextOffset = k + 1 < beats.length ? beats[k + 1].offset : bar.ticks;
  const nextX = k + 1 < beats.length ? beats[k + 1].x : geom.x + geom.w - 6;
  const span = nextOffset - a.offset;
  const frac = span > 0 ? Math.min(1, (offset - a.offset) / span) : 0;
  return { bar: bi, x: a.x + (Math.max(a.x, nextX) - a.x) * frac, box, system: geom.system };
}

/** Score tick of a clicked beat: bar start + the beat's offset (alphaTab ticks are 960/quarter). */
export function tickForBeat(bars: Bar[], barIndex: number, alphaTabPlaybackStart: number): number | null {
  const bar = bars[barIndex];
  if (!bar) return null;
  return bar.tick + Math.max(0, Math.min(bar.ticks, alphaTabPlaybackStart / 2));
}

/**
 * Scroll position that keeps the cursor comfortably in view, or null when no
 * scroll is needed. Page layout: keep the current system in the upper part of
 * the viewport. Horizontal layout: keep the cursor about a third from the left.
 *
 * `reason` 'play' (following playback) scrolls ahead of time, so the reader
 * always sees what comes next; 'seek' (the position jumped while paused)
 * scrolls only when the cursor is out of sight, so a click on the sheet
 * never moves the page under the mouse.
 */
export function followScroll(
  pos: CursorPos,
  view: { scrollTop: number; scrollLeft: number; height: number; width: number },
  layout: 'page' | 'horizontal',
  reason: 'play' | 'seek' = 'play',
): { top?: number; left?: number } | null {
  if (layout === 'horizontal') {
    const target = pos.x - view.width * 0.33;
    const visible =
      reason === 'play'
        ? pos.x >= view.scrollLeft + view.width * 0.1 && pos.x <= view.scrollLeft + view.width * 0.75
        : pos.x >= view.scrollLeft + 8 && pos.x <= view.scrollLeft + view.width - 8;
    return visible ? null : { left: Math.max(0, target) };
  }
  const top = pos.box.y;
  const bottom = pos.box.y + pos.box.h;
  const middle = (top + bottom) / 2;
  const visible =
    reason === 'play'
      ? top >= view.scrollTop + 4 && bottom <= view.scrollTop + view.height - 8
      : middle >= view.scrollTop && middle <= view.scrollTop + view.height;
  if (visible) return null;
  return { top: Math.max(0, top - Math.min(view.height * 0.15, 80)) };
}
