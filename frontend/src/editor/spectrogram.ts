/**
 * Spectral display helpers: frequency <-> vertical position for the backend's
 * tile scale (log, mel or linear), Hz scale ticks, and which tiles a view needs.
 *
 * Tile model (spec §5, backend media.render_spectrogram): `GET
 * /songs/{id}/spectrogram/{name}` returns `{px_per_second, tile_width, height,
 * f_min, f_max, scale, tiles}`. Tile i is a PNG whose columns start at pixel
 * i * tile_width of a strip drawn at px_per_second (column c covers
 * [c, c + 1) / px_per_second seconds). The backend pads the last tile to the
 * full width with its darkest colour; a narrower last tile works too (its real
 * width is used). Rows run from f_max (top) to f_min (bottom). Tiles are already
 * colour-mapped (magma) by the backend.
 */
import type { SpectrogramMeta } from '../score/types';
import type { TimeView } from './coords';

function mel(f: number): number {
  return 2595 * Math.log10(1 + f / 700);
}

function melInv(m: number): number {
  return 700 * (10 ** (m / 2595) - 1);
}

type ScaleMeta = Pick<SpectrogramMeta, 'f_min' | 'f_max' | 'scale'>;

/** Vertical position of frequency `f`: 0 at f_min (bottom), 1 at f_max (top). */
export function freqToFrac(f: number, meta: ScaleMeta): number {
  const { f_min, f_max } = meta;
  if (!(f_max > f_min)) return 0;
  switch (meta.scale) {
    case 'log': {
      const lo = Math.log(Math.max(f_min, 1e-3));
      const hi = Math.log(Math.max(f_max, 1e-3));
      return (Math.log(Math.max(f, 1e-3)) - lo) / (hi - lo);
    }
    case 'mel': {
      const lo = mel(f_min);
      return (mel(f) - lo) / (mel(f_max) - lo);
    }
    default:
      return (f - f_min) / (f_max - f_min);
  }
}

/** Inverse of freqToFrac. */
export function fracToFreq(frac: number, meta: ScaleMeta): number {
  const { f_min, f_max } = meta;
  switch (meta.scale) {
    case 'log': {
      const lo = Math.log(Math.max(f_min, 1e-3));
      const hi = Math.log(Math.max(f_max, 1e-3));
      return Math.exp(lo + frac * (hi - lo));
    }
    case 'mel': {
      const lo = mel(f_min);
      return melInv(lo + frac * (mel(f_max) - lo));
    }
    default:
      return f_min + frac * (f_max - f_min);
  }
}

/** "80", "500", "1k", "2.5k", "16k". */
export function formatHz(f: number): string {
  if (f >= 1000) {
    const k = f / 1000;
    return `${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return `${Math.round(f)}`;
}

export interface HzTick {
  hz: number;
  label: string;
  /** css px from the top of the band. */
  y: number;
}

const LOG_CANDIDATES = [
  20, 30, 50, 100, 200, 300, 500, 1000, 2000, 3000, 5000, 7000, 10000, 15000, 20000,
];
const LOG_PRIORITY = [1000, 100, 10000, 500, 5000, 200, 2000, 50, 20000, 300, 3000, 20, 15000, 7000, 30];

/**
 * Labelled frequencies for a band `height` px tall, at least `minGap` px apart.
 * Round values are preferred (1k, 100, 10k first), then filled in.
 */
export function hzTicks(meta: ScaleMeta, height: number, minGap = 16): HzTick[] {
  if (!(height > 0) || !(meta.f_max > meta.f_min)) return [];
  const yOf = (hz: number) => (1 - freqToFrac(hz, meta)) * height;
  let candidates: number[];
  if (meta.scale === 'linear') {
    const range = meta.f_max - meta.f_min;
    const steps = [100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000];
    const step = steps.find((s) => (s / range) * height >= minGap) ?? steps[steps.length - 1];
    candidates = [];
    for (let f = Math.ceil(meta.f_min / step) * step; f <= meta.f_max; f += step) candidates.push(f);
  } else {
    const inRange = LOG_CANDIDATES.filter((f) => f >= meta.f_min && f <= meta.f_max);
    candidates = LOG_PRIORITY.filter((f) => inRange.includes(f));
  }
  const chosen: HzTick[] = [];
  for (const hz of candidates) {
    const y = yOf(hz);
    // Keep labels off the very edges so they are not clipped.
    if (y < 6 || y > height - 4) continue;
    if (chosen.every((c) => Math.abs(c.y - y) >= minGap)) chosen.push({ hz, label: formatHz(hz), y });
  }
  return chosen.sort((a, b) => a.y - b.y);
}

/** Tile indices [first, last] intersecting a view (empty when last < first). */
export function visibleTiles(meta: Pick<SpectrogramMeta, 'px_per_second' | 'tile_width' | 'tiles'>, view: TimeView): [number, number] {
  if (!(meta.px_per_second > 0) || !(meta.tile_width > 0) || meta.tiles <= 0) return [0, -1];
  const first = Math.floor((view.start * meta.px_per_second) / meta.tile_width);
  const last = Math.floor((view.end * meta.px_per_second - 1e-9) / meta.tile_width);
  return [Math.max(0, first), Math.min(meta.tiles - 1, last)];
}

/** Song-time span covered by tile `i` given its actual pixel width. */
export function tileSpan(meta: Pick<SpectrogramMeta, 'px_per_second' | 'tile_width'>, i: number, widthPx: number): TimeView {
  const start = (i * meta.tile_width) / meta.px_per_second;
  return { start, end: start + widthPx / meta.px_per_second };
}
