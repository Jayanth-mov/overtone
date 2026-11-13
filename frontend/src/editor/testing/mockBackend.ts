/**
 * An in-memory stand-in for the Overtone backend API (spec §5), used by the
 * Editor's Playwright tests through `page.route`. It serves a song library
 * built from `buildDemoSong`: song records, the score, peaks, spectrogram
 * metadata + PNG tiles and WAV audio. Framework-free: `handle()` maps a method
 * and URL to a status, content type and body.
 */
import type { PeaksResponse, Score, Song, SpectrogramMeta } from '../../score/types';
import { buildDemoSong, DEMO_STEMS, encodePng, encodeWav, peaksFor, spectrogramFor, type DemoSongOptions } from './demoSong';

export interface MockResponse {
  status: number;
  contentType: string;
  body: string | Uint8Array;
  headers?: Record<string, string>;
}

export interface MockSong {
  song: Song;
  score: Score | null;
  peaks: Record<string, PeaksResponse>;
  spectrogram: { meta: SpectrogramMeta; png: Uint8Array[] } | null;
  /** Lazily encoded WAV per name ("mix" or a stem). */
  audio: Record<string, () => Uint8Array>;
}

export type Deflate = (data: Uint8Array) => Uint8Array;

/** Build every payload for a demo song. Takes ~1–3 s for a three-minute song. */
export function buildMockSong(deflate: Deflate, opts: DemoSongOptions = {}): MockSong {
  const demo = buildDemoSong(opts);
  const peaks: Record<string, PeaksResponse> = { mix: peaksFor(demo.mix, demo.rate) };
  for (const s of DEMO_STEMS) peaks[s] = peaksFor(demo.stems[s], demo.rate);
  const mono = new Float32Array(demo.mix[0].length);
  for (let i = 0; i < mono.length; i++) mono[i] = (demo.mix[0][i] + demo.mix[1][i]) / 2;
  const spec = spectrogramFor(mono, demo.rate);
  const png = spec.tiles.map((t) => encodePng(t.width, t.height, t.rgb, deflate));
  const audioCache: Record<string, Uint8Array> = {};
  const audio: Record<string, () => Uint8Array> = {
    // Decimated to keep the payloads small; the engine resamples on decode.
    mix: () => (audioCache.mix ??= encodeWav(demo.mix, demo.rate, 2)),
  };
  for (const s of DEMO_STEMS) audio[s] = () => (audioCache[s] ??= encodeWav([demo.stems[s][0]], demo.rate, 2));
  return { song: demo.song, score: demo.score, peaks, spectrogram: { meta: spec.meta, png }, audio };
}

function json(body: unknown, status = 200): MockResponse {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

const notFound = (what: string) => json({ detail: `${what} not found` }, 404);

export class MockBackend {
  readonly songs = new Map<string, MockSong>();
  /** Every request, for assertions ("GET /api/songs/x/peaks/mix"). */
  readonly log: string[] = [];

  add(song: MockSong): this {
    this.songs.set(song.song.id, song);
    return this;
  }

  /** Replace the song record (e.g. to simulate processing states). */
  patchSong(id: string, patch: Partial<Song>) {
    const s = this.songs.get(id);
    if (s) s.song = { ...s.song, ...patch };
  }

  handle(method: string, rawUrl: string): MockResponse {
    const url = new URL(rawUrl, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '');
    this.log.push(`${method} ${path}`);
    if (!path.startsWith('/api')) return notFound('Route');
    const parts = path.slice(4).split('/').filter(Boolean).map(decodeURIComponent);

    if (parts[0] === 'health') return json({ ok: true, version: 'mock' });
    if (parts[0] === 'system') {
      return json({
        version: 'mock',
        disk_free_bytes: 200e9,
        disk_total_bytes: 1e12,
        data_dir: '/data',
        models_dir: '/models',
        tools: {},
        models: {},
      });
    }
    if (parts[0] === 'events') {
      // Keep EventSource quiet: ask it to wait ten minutes before reconnecting.
      return { status: 200, contentType: 'text/event-stream', body: 'retry: 600000\n\n', headers: { 'Cache-Control': 'no-cache' } };
    }
    if (parts[0] !== 'songs') return notFound('Route');
    if (parts.length === 1) {
      if (method === 'GET') return json([...this.songs.values()].map((s) => s.song));
      return json({ detail: 'Uploads are not supported by the mock backend' }, 405);
    }
    const entry = this.songs.get(parts[1]);
    if (!entry) return notFound('Song');
    if (parts.length === 2) {
      if (method === 'GET') return json(entry.song);
      if (method === 'DELETE') {
        this.songs.delete(parts[1]);
        return { status: 204, contentType: 'application/json', body: '' };
      }
      return json(entry.song);
    }
    const [, , kind, name, extra] = parts;
    switch (kind) {
      case 'process':
      case 'cancel':
        return json(entry.song);
      case 'score':
        return entry.score && entry.song.has_score ? json(entry.score) : notFound('Score');
      case 'peaks': {
        const p = name ? entry.peaks[name] : undefined;
        const ready = name === 'mix' ? entry.song.stages.ingest.status === 'done' : entry.song.stems.includes(name ?? '');
        return p && ready ? json(p) : notFound('Peaks');
      }
      case 'spectrogram': {
        if (name !== 'mix' || !entry.spectrogram || entry.song.stages.ingest.status !== 'done') return notFound('Spectrogram');
        if (!extra) return json(entry.spectrogram.meta);
        const i = Number(extra.replace(/\.png$/, ''));
        const png = Number.isInteger(i) ? entry.spectrogram.png[i] : undefined;
        return png ? { status: 200, contentType: 'image/png', body: png } : notFound('Tile');
      }
      case 'audio': {
        const key = name === 'stems' ? extra : name;
        const ready = key === 'mix' ? entry.song.stages.ingest.status === 'done' : entry.song.stems.includes(key ?? '');
        const make = key ? entry.audio[key] : undefined;
        return make && ready ? { status: 200, contentType: 'audio/wav', body: make() } : notFound('Audio');
      }
      default:
        return notFound('Resource');
    }
  }
}
