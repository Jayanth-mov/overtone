import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpectrogramMeta } from '../../score/types';
import { TileStore, type DecodedTile, type TileLod } from '../data';
import type { Palette } from '../palette';
import { buildBeatGrid } from '../scoreData';
import { drawSpectral } from './spectral';
import { drawBeatGrid, MIN_BAR_LINE_PX, MIN_BEAT_LINE_PX } from './timeline';

afterEach(() => vi.unstubAllGlobals());

/** A 2D context that records the calls the renderers make. */
function recorder() {
  const rects: { x: number; y: number; w: number; h: number; style: string }[] = [];
  const images: number[][] = [];
  const ctx = {
    fillStyle: '',
    font: '',
    textAlign: 'left',
    textBaseline: 'top',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
    fillRect(x: number, y: number, w: number, h: number) {
      rects.push({ x, y, w, h, style: String(this.fillStyle) });
    },
    fillText() {},
    measureText: (s: string) => ({ width: s.length * 6 }),
    drawImage(_img: unknown, ...args: number[]) {
      images.push(args);
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, rects, images };
}

const palette = new Proxy({} as Palette, { get: (_t, k) => (k === 'stems' ? {} : `#${String(k)}`) });

/** A 4-minute 4/4 song at 120 BPM: 121 bars of 2 s. */
function bars(n = 121) {
  return Array.from({ length: n }, (_, i) => ({
    index: i,
    tick: i * 1920,
    ticks: 1920,
    start_s: i * 2,
    end_s: i * 2 + 2,
    beats_s: [0, 0.5, 1, 1.5].map((b) => i * 2 + b),
    pickup: false,
  }));
}

describe('drawBeatGrid', () => {
  it('thins bar lines out so a zoomed-out song is not covered in stripes', () => {
    const grid = buildBeatGrid(bars());
    const { ctx, rects } = recorder();
    // The whole song (242 s) in 900 px: a bar every 7.4 px.
    drawBeatGrid(ctx, { width: 900, top: 0, height: 100, dpr: 1, view: { start: 0, end: 242 }, grid, palette });
    const xs = rects.map((r) => r.x).sort((a, b) => a - b);
    expect(xs.length).toBeGreaterThan(10);
    for (let i = 1; i < xs.length; i++) expect(xs[i] - xs[i - 1]).toBeGreaterThanOrEqual(MIN_BAR_LINE_PX - 1);
    // Only bar lines: beats are far closer than MIN_BEAT_LINE_PX.
    expect(rects.every((r) => r.style === '#laneDownbeat')).toBe(true);
  });

  it('draws every bar and beat when zoomed in', () => {
    const grid = buildBeatGrid(bars());
    const { ctx, rects } = recorder();
    drawBeatGrid(ctx, { width: 1000, top: 0, height: 100, dpr: 1, view: { start: 20, end: 30 }, grid, palette });
    const beatPx = (0.5 / 10) * 1000;
    expect(beatPx).toBeGreaterThan(MIN_BEAT_LINE_PX);
    expect(rects.filter((r) => r.style === '#laneDownbeat').length).toBe(6); // 20, 22 … 30
    expect(rects.filter((r) => r.style === '#laneBeat').length).toBe(15);
  });
});

describe('drawSpectral', () => {
  const meta: SpectrogramMeta = { px_per_second: 100, tile_width: 2048, height: 512, f_min: 30, f_max: 16000, scale: 'log', tiles: 12 };

  function storeWithTiles() {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob([new Uint8Array(4)]), { status: 200 })));
    const lods: TileLod[] = [];
    const decode = async (_b: Blob, lod: TileLod): Promise<DecodedTile> => {
      lods.push(lod);
      const width = 2048 / lod;
      return { image: { width, height: 512 } as unknown as CanvasImageSource, width, height: 512, sourceWidth: 2048 };
    };
    return { store: new TileStore(1e9, decode), lods };
  }

  const params = (store: TileStore, view: { start: number; end: number }, width: number) => ({
    width,
    height: 300,
    dpr: 2,
    view,
    meta,
    message: null,
    songId: 's',
    name: 'mix',
    version: 'v',
    grid: null,
    palette,
    onTileReady: () => {},
    store,
  });

  it('asks for decimated tiles when zoomed out and maps time into their pixels', async () => {
    const { store, lods } = storeWithTiles();
    // 240 s on 600 css px at DPR 2: 1200 device px for 24000 tile px, 20 tile px per device px.
    const view = { start: 0, end: 240 };
    let r = recorder();
    expect(drawSpectral(r.ctx, params(store, view, 600))).toBe(12); // all loading
    await vi.waitFor(() => expect(lods.length).toBe(12));
    expect(new Set(lods)).toEqual(new Set([16]));
    await vi.waitFor(() => {
      r = recorder();
      expect(drawSpectral(r.ctx, params(store, view, 600))).toBe(0);
      expect(r.images.length).toBe(12);
    });
    // Tile 1 covers 20.48–40.96 s, all visible: the whole 128 px bitmap is drawn.
    const [sx, sy, sw, sh, dx, , dw, dh] = r.images[1];
    expect([sx, sy, sw, sh]).toEqual([0, 0, 128, 512]);
    expect(dx).toBeCloseTo(51, 0); // 20.48 s of 240 s across 600 px
    expect(dw).toBeCloseTo(51.5, 0);
    expect(dh).toBe(300);
  });

  it('uses full-resolution tiles when zoomed in, with source x in tile pixels', async () => {
    const { store, lods } = storeWithTiles();
    const view = { start: 25, end: 30 }; // inside tile 1 (20.48–40.96 s)
    drawSpectral(recorder().ctx, params(store, view, 1000));
    await vi.waitFor(() => expect(lods).toEqual([1]));
    let r = recorder();
    await vi.waitFor(() => {
      r = recorder();
      drawSpectral(r.ctx, params(store, view, 1000));
      expect(r.images.length).toBe(1);
    });
    const [sx, , sw] = r.images[0];
    expect(sx).toBeCloseTo(2500 - 2048, 6);
    expect(sw).toBeCloseTo(500, 6);
  });
});
