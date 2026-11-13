/**
 * Spectral display: draws the backend's magma tiles for the visible range and
 * the Hz scale beside them. Tiles are requested lazily from the TileStore at the
 * resolution the zoom needs (a narrower copy when zoomed out); a tile that is
 * still loading shows another resolution of it if one is ready, else leaves its
 * area dark, and triggers a redraw when it arrives.
 */
import type { SpectrogramMeta } from '../../score/types';
import { timeToX, type TimeView } from '../coords';
import { tileLod, tileStore, tileUrl, type TileStore } from '../data';
import { font, type Palette } from '../palette';
import type { BeatGrid } from '../scoreData';
import { hzTicks, visibleTiles } from '../spectrogram';
import { drawMessage } from './audio';
import { crisp, drawBeatGrid } from './timeline';

export interface SpectralParams {
  width: number;
  height: number;
  dpr: number;
  view: TimeView;
  meta: SpectrogramMeta | null;
  /** Shown when there is no metadata (missing, loading, failed). */
  message: string | null;
  songId: string;
  name: string;
  version: string;
  grid: BeatGrid | null;
  palette: Palette;
  /** Called when a requested tile finishes loading. */
  onTileReady: () => void;
  /** Tile cache (tests pass their own). */
  store?: TileStore;
}

/** Draws the tiles; returns how many visible tiles have nothing to show yet. */
export function drawSpectral(ctx: CanvasRenderingContext2D, p: SpectralParams): number {
  const { width, height, dpr, view, meta, palette: c } = p;
  const store = p.store ?? tileStore;
  ctx.fillStyle = c.editorBg;
  ctx.fillRect(0, 0, width, height);
  if (!meta) {
    if (p.message) drawMessage(ctx, p.message, width / 2, height / 2, c);
    return 0;
  }
  const pps = meta.px_per_second;
  const span = view.end - view.start;
  const [i0, i1] = visibleTiles(meta, view);
  // Tile pixels per device pixel at this zoom: how far the tiles may be decimated.
  const lod = tileLod(span > 0 && width > 0 ? (pps * span) / (width * dpr) : 1);
  store.beginFrame();
  let pending = 0;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'medium';
  for (let i = i0; i <= i1; i++) {
    // Starts (or re-tries) the download and registers for a redraw when it lands.
    const tile = store.use(tileUrl(p.songId, p.name, i, p.version), lod, p.onTileReady);
    if (tile.status !== 'ready' || !tile.image) {
      if (tile.status === 'loading') pending++;
      continue;
    }
    const tileX = i * meta.tile_width;
    const sx0 = Math.max(0, view.start * pps - tileX);
    const sx1 = Math.min(tile.sourceWidth, view.end * pps - tileX);
    if (sx1 <= sx0) continue;
    // Snap destination edges outward to device pixels so neighbouring tiles meet without seams.
    const dx0 = Math.floor(timeToX((tileX + sx0) / pps, view, width) * dpr) / dpr;
    const dx1 = Math.ceil(timeToX((tileX + sx1) / pps, view, width) * dpr) / dpr;
    const k = tile.width / tile.sourceWidth; // bitmap pixels per tile pixel (< 1 when decimated)
    ctx.drawImage(tile.image, sx0 * k, 0, (sx1 - sx0) * k, tile.height, dx0, 0, Math.max(1 / dpr, dx1 - dx0), height);
  }
  if (p.grid) drawBeatGrid(ctx, { width, top: 0, height, dpr, view, grid: p.grid, palette: c, alpha: 0.35 });
  if (pending > 0 && i1 >= i0 && pending === i1 - i0 + 1) {
    drawMessage(ctx, 'Loading spectral display…', width / 2, height / 2, c);
  }
  return pending;
}

/** The right-hand frequency scale of the spectral display. */
export function drawHzScale(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  dpr: number,
  meta: SpectrogramMeta | null,
  palette: Palette,
) {
  const c = palette;
  ctx.fillStyle = c.bgPanelAlt;
  ctx.fillRect(0, 0, width, height);
  const lw = 1 / dpr;
  ctx.fillStyle = c.border;
  ctx.fillRect(0, 0, lw, height);
  ctx.fillRect(0, 0, width, Math.max(lw, 1));
  if (!meta) return;
  ctx.font = font(c, 9.5);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.fillStyle = c.scaleText;
  for (const t of hzTicks(meta, height, 15)) {
    ctx.fillRect(0, crisp(t.y, dpr), 4, lw);
    ctx.fillText(t.label, width - 5, t.y);
  }
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillStyle = c.textDim;
  ctx.fillText('Hz', 6, height - 2);
}
