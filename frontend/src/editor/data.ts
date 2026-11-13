/**
 * Editor data loading and caching: waveform peaks, spectrogram metadata and
 * spectrogram tile images.
 *
 * Every resource is keyed by song id, name ("mix" or a stem) and a version
 * string derived from the song record (the finish time of the stage that wrote
 * it), so re-processing a song fetches fresh data while switching songs or
 * remounting the panel reuses what is already decoded. A 404 means "not made
 * yet" (status `missing`) and is retried automatically when the version changes.
 * Any other failure (network error, backend restart, 500) is retried with a
 * back-off (2 s, 4 s, 8 s … 1 min) while something on screen still needs it.
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { api, ApiError, decodePeaks } from '../api/client';
import type { Song, SpectrogramMeta } from '../score/types';
import { buildPeakData, type PeakData } from './peaks';

export type ResourceStatus = 'idle' | 'loading' | 'ready' | 'missing' | 'error';

export interface Resource<T> {
  status: ResourceStatus;
  data: T | null;
  error: string | null;
}

const IDLE: Resource<never> = Object.freeze({ status: 'idle', data: null, error: null }) as Resource<never>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Wait before fetching a failed resource again, after `attempts` failures in a row. */
export function retryDelay(attempts: number): number {
  return Math.min(60_000, 2000 * 2 ** Math.max(0, attempts - 1));
}

/** A keyed cache of async resources with change notification, LRU eviction and retry back-off. */
export class ResourceCache<T> {
  private readonly entries = new Map<string, Resource<T>>();
  private readonly inflight = new Map<string, Promise<T | null>>();
  private readonly listeners = new Map<string, Set<() => void>>();
  /** Consecutive failures per key and when the next attempt may start. */
  private readonly failures = new Map<string, { attempts: number; retryAt: number }>();

  constructor(private readonly max: number) {}

  get(key: string): Resource<T> | undefined {
    return this.entries.get(key);
  }

  /** When a failed key may be fetched again (ms since epoch); 0 if it has not failed. */
  retryAt(key: string): number {
    return this.failures.get(key)?.retryAt ?? 0;
  }

  /** True when `key` was never loaded, or failed and its back-off has passed. */
  needsLoad(key: string, now = Date.now()): boolean {
    const cur = this.entries.get(key);
    if (!cur) return true;
    return cur.status === 'error' && !this.inflight.has(key) && now >= this.retryAt(key);
  }

  /** Start loading `key` unless it is loaded or loading. Resolves to the data (null on failure). */
  load(key: string, loader: () => Promise<T>): Promise<T | null> {
    const cur = this.entries.get(key);
    if (cur?.status === 'ready') return Promise.resolve(cur.data);
    const pending = this.inflight.get(key);
    if (pending) return pending;
    this.put(key, { status: 'loading', data: null, error: null });
    const p = loader().then(
      (data) => {
        this.inflight.delete(key);
        this.failures.delete(key);
        this.put(key, { status: 'ready', data, error: null });
        return data;
      },
      (err: unknown) => {
        this.inflight.delete(key);
        const missing = err instanceof ApiError && err.status === 404;
        if (missing) this.failures.delete(key);
        else {
          const attempts = (this.failures.get(key)?.attempts ?? 0) + 1;
          this.failures.set(key, { attempts, retryAt: Date.now() + retryDelay(attempts) });
        }
        this.put(key, { status: missing ? 'missing' : 'error', data: null, error: errorMessage(err) });
        return null;
      },
    );
    this.inflight.set(key, p);
    return p;
  }

  /** Drop a key so the next load fetches again right away (a manual retry). */
  invalidate(key: string) {
    if (this.inflight.has(key)) return;
    this.failures.delete(key);
    if (this.entries.delete(key)) this.notify(key);
  }

  subscribe(key: string, fn: () => void): () => void {
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(key);
    };
  }

  private put(key: string, r: Resource<T>) {
    this.entries.delete(key);
    this.entries.set(key, r);
    // Evict least recently written entries nobody is waiting for.
    if (this.entries.size > this.max) {
      for (const k of this.entries.keys()) {
        if (this.entries.size <= this.max) break;
        if (k === key || this.inflight.has(k) || this.listeners.has(k)) continue;
        this.entries.delete(k);
        this.failures.delete(k);
      }
    }
    this.notify(key);
  }

  private notify(key: string) {
    const set = this.listeners.get(key);
    if (set) for (const fn of Array.from(set)) fn();
  }
}

export type ResourceHandle<T> = Resource<T> & { retry: () => void };

/**
 * Load the given keys when needed and, while mounted, retry the failed ones
 * once their back-off has passed. `snapshot` changes whenever an entry does, so
 * every new failure schedules the next attempt.
 */
function useLoadAndRetry<T>(cache: ResourceCache<T>, keys: string[], loaderFor: (i: number) => () => Promise<T>, snapshot: unknown) {
  const loaderRef = useRef(loaderFor);
  loaderRef.current = loaderFor;
  useEffect(() => {
    const now = Date.now();
    let wait = Infinity;
    keys.forEach((k, i) => {
      if (cache.needsLoad(k, now)) void cache.load(k, loaderRef.current(i));
      else if (cache.get(k)?.status === 'error') wait = Math.min(wait, cache.retryAt(k) - now);
    });
    if (!Number.isFinite(wait)) return;
    const timer = setTimeout(() => {
      keys.forEach((k, i) => {
        if (cache.needsLoad(k)) void cache.load(k, loaderRef.current(i));
      });
    }, Math.max(0, wait));
    return () => clearTimeout(timer);
  }, [cache, keys, snapshot]);
}

function useResource<T>(cache: ResourceCache<T>, key: string | null, loader: () => Promise<T>): ResourceHandle<T> {
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const subscribe = useCallback((cb: () => void) => (key ? cache.subscribe(key, cb) : () => {}), [cache, key]);
  const getSnapshot = useCallback(() => (key ? (cache.get(key) ?? IDLE) : IDLE), [cache, key]);
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const keys = useMemo(() => (key ? [key] : []), [key]);
  useLoadAndRetry(cache, keys, () => () => loaderRef.current(), snap);
  const retry = useCallback(() => {
    if (!key) return;
    cache.invalidate(key);
    void cache.load(key, () => loaderRef.current());
  }, [cache, key]);
  return { ...snap, retry };
}

// --------------------------------------------------------------------------- //
// Versions: which stage produced a resource
// --------------------------------------------------------------------------- //

/** Version of the mix peaks and spectrogram (written by ingest); null until ingest is done. */
export function mixVersion(song: Song | null | undefined): string | null {
  if (!song || song.stages?.ingest?.status !== 'done') return null;
  return song.stages.ingest.finished_at ?? 'done';
}

/** Version of the stem peaks (written by separation); null while there are no stems. */
export function stemsVersion(song: Song | null | undefined): string | null {
  if (!song || !song.stems?.length) return null;
  return song.stages?.separate?.finished_at ?? `stems:${song.stems.join(',')}`;
}

// --------------------------------------------------------------------------- //
// Peaks
// --------------------------------------------------------------------------- //

export const peaksCache = new ResourceCache<PeakData>(48);

export function peaksKey(songId: string, name: string, version: string): string {
  return `${songId}|${name}|${version}`;
}

async function fetchPeakData(songId: string, name: string): Promise<PeakData> {
  const resp = await api.getPeaks(songId, name);
  if (!(resp.length >= 0) || !(resp.channels >= 1) || typeof resp.data !== 'string') {
    throw new Error('Malformed peaks payload');
  }
  return buildPeakData(resp, decodePeaks(resp));
}

/** Peaks for "mix" or a stem; idle while `version` is null (the data cannot exist yet). */
export function usePeaks(songId: string | null, name: string, version: string | null): ResourceHandle<PeakData> {
  const key = songId && version ? peaksKey(songId, name, version) : null;
  return useResource(peaksCache, key, () => fetchPeakData(songId!, name));
}

/** Peaks for several names at once (e.g. every stem for the overview), in the given order. */
export function usePeaksMany(songId: string | null, names: string[], version: string | null): Resource<PeakData>[] {
  const joined = names.join('\u0000');
  const list = useMemo(() => joined.split('\u0000').filter(Boolean), [joined]);
  const keys = useMemo(
    () => (songId && version ? list.map((n) => peaksKey(songId, n, version)) : []),
    [songId, version, list],
  );
  const lastRef = useRef<Resource<PeakData>[]>([]);
  const subscribe = useCallback(
    (cb: () => void) => {
      const offs = keys.map((k) => peaksCache.subscribe(k, cb));
      return () => offs.forEach((off) => off());
    },
    [keys],
  );
  const getSnapshot = useCallback(() => {
    const next = keys.map((k) => peaksCache.get(k) ?? IDLE);
    const prev = lastRef.current;
    if (prev.length === next.length && prev.every((r, i) => r === next[i])) return prev;
    lastRef.current = next;
    return next;
  }, [keys]);
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useLoadAndRetry(peaksCache, keys, (i) => () => fetchPeakData(songId!, list[i]), snap);
  return snap;
}

// --------------------------------------------------------------------------- //
// Spectrogram
// --------------------------------------------------------------------------- //

export const spectroMetaCache = new ResourceCache<SpectrogramMeta>(24);

export function useSpectrogramMeta(
  songId: string | null,
  name: string,
  version: string | null,
): ResourceHandle<SpectrogramMeta> {
  const key = songId && version ? `${songId}|${name}|${version}` : null;
  return useResource(spectroMetaCache, key, async () => {
    const meta = await api.getSpectrogramMeta(songId!, name);
    if (!(meta.px_per_second > 0) || !(meta.tile_width > 0) || !(meta.height > 0) || !(meta.tiles >= 0)) {
      throw new Error('Malformed spectrogram metadata');
    }
    return meta;
  });
}

export function tileUrl(songId: string, name: string, index: number, version: string): string {
  return `${api.spectrogramTileUrl(songId, name, index)}?v=${encodeURIComponent(version)}`;
}

/**
 * Horizontal decimation a tile can be decoded at. The backend's tiles are
 * 2048 × 512 px (4 MiB decoded); a zoomed-out view shrinks them 10–100×, so it
 * keeps a 4× or 16× narrower copy instead (full height: the frequency axis keeps
 * its detail). Downscaling once at decode time also looks smoother than letting
 * every redraw shrink the full tile.
 */
export const TILE_LODS = [1, 4, 16] as const;
export type TileLod = (typeof TILE_LODS)[number];

/** Other resolutions to show while a tile loads: the nearest first, finer before coarser. */
const FALLBACK_LODS: Record<TileLod, TileLod[]> = { 1: [4, 16], 4: [1, 16], 16: [4, 1] };

/** The coarsest decimation that still gives at least one tile pixel per device pixel. */
export function tileLod(tilePxPerDevicePx: number): TileLod {
  let best: TileLod = 1;
  for (const d of TILE_LODS) if (d <= tilePxPerDevicePx) best = d;
  return best;
}

export interface Tile {
  status: 'loading' | 'ready' | 'error';
  image: CanvasImageSource | null;
  /** Bitmap size in pixels (the width is decimated by `lod`). */
  width: number;
  height: number;
  /** Width of the tile PNG itself; source x positions are in these pixels. */
  sourceWidth: number;
  lod: TileLod;
  /** When a failed tile may be requested again (ms since epoch). */
  retryAt: number;
}

interface TileEntry extends Tile {
  /** Decoded size in bytes (RGBA). */
  bytes: number;
  /** Last draw that used it (see TileStore.beginFrame). */
  frame: number;
}

export type DecodedTile = Pick<Tile, 'image' | 'width' | 'height' | 'sourceWidth'>;
export type TileDecoder = (blob: Blob, lod: TileLod) => Promise<DecodedTile>;

function closeImage(image: CanvasImageSource | null) {
  if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close();
}

/** Decode a tile PNG, decimated horizontally by `lod` (needs createImageBitmap; else full size). */
export async function decodeTile(blob: Blob, lod: TileLod): Promise<DecodedTile> {
  if (typeof createImageBitmap === 'function') {
    const full = await createImageBitmap(blob);
    if (lod === 1) return { image: full, width: full.width, height: full.height, sourceWidth: full.width };
    try {
      const small = await createImageBitmap(full, {
        resizeWidth: Math.max(1, Math.round(full.width / lod)),
        resizeHeight: full.height,
        resizeQuality: 'high',
      });
      return { image: small, width: small.width, height: small.height, sourceWidth: full.width };
    } finally {
      full.close();
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return { image: img, width: img.naturalWidth, height: img.naturalHeight, sourceWidth: img.naturalWidth };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Decoded tile pixels kept in memory: about 24 full-resolution backend tiles. */
export const TILE_BUDGET_BYTES = 96 * 1024 * 1024;
/** Failed entries remembered (for their retry back-off) before the oldest are forgotten. */
const MAX_FAILED_TILES = 512;
const TILE_RETRY_MS = 15_000;

/**
 * Spectrogram tile images, loaded lazily (only the tiles a view needs, at the
 * resolution it needs) and kept in an LRU bounded by decoded bytes. The tiles
 * used by the latest draw are never evicted, so a view wider than the budget
 * still draws completely instead of reloading tiles forever.
 */
export class TileStore {
  private readonly tiles = new Map<string, TileEntry>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private frame = 0;
  private used = 0;

  constructor(
    private readonly maxBytes = TILE_BUDGET_BYTES,
    private readonly decode: TileDecoder = decodeTile,
  ) {}

  /** Decoded bytes currently held. */
  get bytes(): number {
    return this.used;
  }

  /** Start a draw: tiles used from now until the next call are its working set. */
  beginFrame() {
    this.frame++;
  }

  /** The entry for `url` at exactly `lod`, if any (no side effects). */
  peek(url: string, lod: TileLod = 1): Tile | undefined {
    return this.tiles.get(`${url}#${lod}`);
  }

  /**
   * The tile to draw for `url` at `lod`. Starts (or, after the back-off,
   * re-tries) its download when needed and calls `onReady` once when it
   * settles. Until it is ready, a ready copy at another resolution is returned
   * so the area stays painted; otherwise the loading or failed entry.
   */
  use(url: string, lod: TileLod, onReady?: () => void): Tile {
    const key = `${url}#${lod}`;
    let t = this.tiles.get(key);
    if (!t || (t.status === 'error' && Date.now() >= t.retryAt)) {
      t = { status: 'loading', image: null, width: 0, height: 0, sourceWidth: 0, lod, retryAt: 0, bytes: 0, frame: this.frame };
      this.tiles.delete(key);
      this.tiles.set(key, t);
      void this.load(key, url, lod);
    }
    if (t.status === 'ready') return this.touch(key, t);
    if (onReady && t.status === 'loading') {
      let set = this.waiters.get(key);
      if (!set) this.waiters.set(key, (set = new Set()));
      set.add(onReady);
    }
    for (const d of FALLBACK_LODS[lod]) {
      const k = `${url}#${d}`;
      const o = this.tiles.get(k);
      if (o?.status === 'ready') return this.touch(k, o);
    }
    return t;
  }

  private touch(key: string, t: TileEntry): TileEntry {
    t.frame = this.frame;
    this.tiles.delete(key);
    this.tiles.set(key, t);
    return t;
  }

  private async load(key: string, url: string, lod: TileLod) {
    let next: TileEntry;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await this.decode(await res.blob(), lod);
      next = { status: 'ready', ...d, lod, retryAt: 0, bytes: Math.max(0, d.width * d.height * 4), frame: this.frame };
    } catch {
      next = { status: 'error', image: null, width: 0, height: 0, sourceWidth: 0, lod, retryAt: Date.now() + TILE_RETRY_MS, bytes: 0, frame: this.frame };
    }
    // The loading entry is still in place: loading entries are never evicted or replaced.
    this.tiles.delete(key);
    this.tiles.set(key, next);
    this.used += next.bytes;
    this.evict();
    const set = this.waiters.get(key);
    this.waiters.delete(key);
    if (set) for (const fn of set) fn();
  }

  private evict() {
    let failed = 0;
    for (const t of this.tiles.values()) if (t.status === 'error') failed++;
    for (const [key, t] of this.tiles) {
      if (this.used <= this.maxBytes && failed <= MAX_FAILED_TILES) break;
      if (t.status === 'error' && failed > MAX_FAILED_TILES) {
        this.tiles.delete(key);
        failed--;
        continue;
      }
      // Never the latest draw's working set, nor downloads still in flight.
      if (t.status !== 'ready' || t.frame === this.frame || this.used <= this.maxBytes) continue;
      this.tiles.delete(key);
      this.used -= t.bytes;
      closeImage(t.image);
    }
  }
}

export const tileStore = new TileStore();
