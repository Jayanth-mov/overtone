import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import type { Song } from '../score/types';
import {
  mixVersion,
  peaksCache,
  ResourceCache,
  retryDelay,
  stemsVersion,
  tileLod,
  TileStore,
  usePeaks,
  type DecodedTile,
  type ResourceHandle,
  type TileLod,
} from './data';
import type { PeakData } from './peaks';
import { buildDemoSong, peaksFor } from './testing/demoSong';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('ResourceCache', () => {
  it('loads once, notifies subscribers and dedupes concurrent loads', async () => {
    const cache = new ResourceCache<number>(4);
    const loader = vi.fn(async () => 42);
    const seen: string[] = [];
    cache.subscribe('a', () => seen.push(cache.get('a')!.status));
    const p1 = cache.load('a', loader);
    const p2 = cache.load('a', loader);
    expect(cache.get('a')!.status).toBe('loading');
    expect(await p1).toBe(42);
    expect(await p2).toBe(42);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['loading', 'ready']);
    expect(await cache.load('a', loader)).toBe(42);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('maps a 404 to "missing" and other failures to "error"; invalidate allows a retry', async () => {
    const cache = new ResourceCache<number>(4);
    await cache.load('m', async () => {
      throw new ApiError(404, 'Peaks not found');
    });
    expect(cache.get('m')).toMatchObject({ status: 'missing', data: null });
    expect(cache.needsLoad('m')).toBe(false); // "not made yet" waits for a new version
    await cache.load('e', async () => {
      throw new Error('boom');
    });
    expect(cache.get('e')).toMatchObject({ status: 'error', error: 'boom' });
    cache.invalidate('e');
    expect(cache.get('e')).toBeUndefined();
    expect(await cache.load('e', async () => 7)).toBe(7);
  });

  it('retries a failure after a growing back-off, and forgets the failures once it loads', async () => {
    expect([1, 2, 3, 4, 10].map(retryDelay)).toEqual([2000, 4000, 8000, 16000, 60000]);
    const cache = new ResourceCache<number>(4);
    const t0 = Date.now();
    await cache.load('x', async () => {
      throw new Error('backend restarting');
    });
    expect(cache.needsLoad('x', t0)).toBe(false);
    expect(cache.retryAt('x')).toBeGreaterThanOrEqual(t0 + 2000);
    expect(cache.needsLoad('x', cache.retryAt('x'))).toBe(true);
    await cache.load('x', async () => {
      throw new Error('still restarting');
    });
    expect(cache.retryAt('x') - Date.now()).toBeGreaterThan(3000); // second failure: 4 s
    await cache.load('x', async () => 5);
    expect(cache.get('x')!.data).toBe(5);
    expect(cache.retryAt('x')).toBe(0);
  });

  it('evicts the oldest entries nobody is watching', async () => {
    const cache = new ResourceCache<number>(2);
    const off = cache.subscribe('keep', () => {});
    await cache.load('keep', async () => 1);
    await cache.load('b', async () => 2);
    await cache.load('c', async () => 3);
    await cache.load('d', async () => 4);
    expect(cache.get('keep')).toBeDefined(); // watched
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('d')!.data).toBe(4);
    off();
  });
});

describe('usePeaks', () => {
  it('recovers on its own from a failed request while the waveform is on screen', async () => {
    vi.useFakeTimers();
    const demo = buildDemoSong({ rate: 2000 });
    const payload = peaksFor(demo.mix, demo.rate, 1024);
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls++;
        if (calls === 1) throw new TypeError('Failed to fetch'); // e.g. the backend was restarting
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }),
    );
    let seen: ResourceHandle<PeakData> | null = null;
    function Probe() {
      seen = usePeaks('retry-song', 'mix', 'v1');
      return null;
    }
    render(<Probe />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(seen!.status).toBe('error');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(calls).toBe(2);
    expect(seen!.status).toBe('ready');
    expect(seen!.data!.channels).toBe(2);
    peaksCache.invalidate('retry-song|mix|v1');
  });
});

describe('resource versions', () => {
  const { song } = buildDemoSong({ rate: 2000 });

  it('ties the mix to ingest and stems to separation', () => {
    expect(mixVersion(song)).toBe(song.stages.ingest.finished_at);
    expect(stemsVersion(song)).toBe(song.stages.separate.finished_at);
    const preparing: Song = { ...song, stems: [], stages: { ...song.stages, ingest: { ...song.stages.ingest, status: 'running' } } };
    expect(mixVersion(preparing)).toBeNull();
    expect(stemsVersion(preparing)).toBeNull();
    expect(mixVersion(null)).toBeNull();
  });
});

/** A decoder producing fake bitmaps: `w` px wide (decimated by lod) and `h` px tall. */
function fakeDecoder(w: number, h: number) {
  const calls: TileLod[] = [];
  const decode = async (_blob: Blob, lod: TileLod): Promise<DecodedTile> => {
    calls.push(lod);
    const width = Math.max(1, Math.round(w / lod));
    return { image: { width, height: h } as unknown as CanvasImageSource, width, height: h, sourceWidth: w };
  };
  return { decode, calls };
}

function okFetch() {
  const fn = vi.fn(async () => new Response(new Blob([new Uint8Array(8)]), { status: 200 }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

/** Load one tile and wait until it settles. */
function load(store: TileStore, url: string, lod: TileLod = 1) {
  return new Promise<void>((resolve) => {
    const t = store.use(url, lod, resolve);
    if (t.status !== 'loading') resolve();
  });
}

describe('TileStore', () => {
  it('picks the decimation a zoom level needs', () => {
    expect(tileLod(0.3)).toBe(1); // zoomed in: tiles are magnified
    expect(tileLod(3.9)).toBe(1);
    expect(tileLod(4)).toBe(4);
    expect(tileLod(15)).toBe(4);
    expect(tileLod(16)).toBe(16);
    expect(tileLod(500)).toBe(16); // whole long song: the 16× copy is still sharper than the screen
  });

  it('reports failures, then allows a retry after the back-off', async () => {
    const fetchMock = vi.fn(async () => new Response('nope', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const store = new TileStore(1e9, fakeDecoder(8, 4).decode);
    const pending = store.use('/t/0.png', 1);
    expect(pending.status).toBe('loading');
    await load(store, '/t/0.png');
    await vi.waitFor(() => expect(store.peek('/t/0.png')!.status).toBe('error'));
    const failed = store.peek('/t/0.png')!;
    // Within the back-off a request does not refetch.
    store.use('/t/0.png', 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    failed.retryAt = 0;
    store.use('/t/0.png', 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stays within its byte budget, evicting the least recently drawn tiles', async () => {
    okFetch();
    // 10 × 10 px tiles: 400 bytes each; room for 3.
    const store = new TileStore(1200, fakeDecoder(10, 10).decode);
    for (let i = 0; i < 5; i++) {
      store.beginFrame(); // each tile drawn in its own frame
      await load(store, `/t/${i}.png`);
    }
    expect(store.bytes).toBeLessThanOrEqual(1200);
    expect(store.peek('/t/0.png')).toBeUndefined();
    expect(store.peek('/t/1.png')).toBeUndefined();
    expect(store.peek('/t/4.png')!.status).toBe('ready');
  });

  it('never evicts tiles of the current draw, even past the budget (no reload loop)', async () => {
    okFetch();
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const store = new TileStore(1000, fakeDecoder(10, 10).decode); // room for 2 tiles of 400 bytes
    store.beginFrame();
    await Promise.all([0, 1, 2, 3].map((i) => load(store, `/t/${i}.png`)));
    for (let i = 0; i < 4; i++) expect(store.peek(`/t/${i}.png`)!.status).toBe('ready');
    // Redrawing the same view uses the cached tiles: nothing is fetched again.
    store.beginFrame();
    for (let i = 0; i < 4; i++) expect(store.use(`/t/${i}.png`, 1).status).toBe('ready');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    // The next view needs other tiles: the old ones beyond the budget go.
    store.beginFrame();
    await load(store, '/t/9.png');
    expect(store.bytes).toBeLessThanOrEqual(1000);
    expect(store.peek('/t/9.png')!.status).toBe('ready');
  });

  it('decodes zoomed-out tiles narrower and shows another resolution while one loads', async () => {
    okFetch();
    const dec = fakeDecoder(2048, 512);
    const store = new TileStore(1e9, dec.decode);
    store.beginFrame();
    await load(store, '/t/0.png', 1);
    // Zooming out asks for the 16× copy: until it lands the full tile is drawn.
    let ready = false;
    const meanwhile = store.use('/t/0.png', 16, () => (ready = true));
    expect(meanwhile.status).toBe('ready');
    expect(meanwhile.lod).toBe(1);
    await vi.waitFor(() => expect(ready).toBe(true));
    const small = store.use('/t/0.png', 16);
    expect(small).toMatchObject({ lod: 16, width: 128, height: 512, sourceWidth: 2048 });
    expect(dec.calls).toEqual([1, 16]);
    // A decimated tile costs 1/16 of the memory.
    expect(store.bytes).toBe(2048 * 512 * 4 + 128 * 512 * 4);
  });
});
