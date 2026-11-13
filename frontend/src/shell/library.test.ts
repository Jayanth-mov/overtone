/**
 * Library/session logic: song list sync over REST + events, connection
 * tracking and reconnect, selection → audio engine loading (race-free),
 * score caching, uploads, quick-fix overrides and deletion.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Score, ServerEvent, Song } from '../score/types';
import { makeScore, makeSong, processingStages, stage } from './testing/fixtures';

const h = vi.hoisted(() => {
  interface FakeEngineState {
    songId: string | null;
    loaded: boolean;
    loading: boolean;
    availableStems: string[];
    duration: number;
    error: string | null;
  }
  const blank = (): FakeEngineState => ({ songId: null, loaded: false, loading: false, availableStems: [], duration: 0, error: null });
  let state = blank();
  const engine = {
    // Overridable per test to control timing.
    loadImpl: null as null | ((id: string) => Promise<void>),
    load: vi.fn(async (id: string, opts: { stems: string[]; duration?: number }) => {
      state = { ...state, songId: id, loading: true, loaded: false, error: null };
      if (engine.loadImpl) await engine.loadImpl(id);
      state = { songId: id, loading: false, loaded: true, availableStems: [...opts.stems], duration: opts.duration ?? 0, error: null };
    }),
    setState(patch: Partial<FakeEngineState>) {
      state = { ...state, ...patch };
    },
    addStems: vi.fn(async (stems: string[]) => {
      await new Promise((r) => setTimeout(r, 5));
      state = { ...state, availableStems: [...state.availableStems, ...stems] };
    }),
    unload: vi.fn(() => {
      state = blank();
    }),
    getState: () => state,
    setBeatGrid: vi.fn(),
    setGuideNotes: vi.fn(),
    reset() {
      state = blank();
      engine.loadImpl = null;
    },
  };
  const api = {
    health: vi.fn(),
    listSongs: vi.fn(),
    getScore: vi.fn(),
    uploadSong: vi.fn(),
    patchSong: vi.fn(),
    deleteSong: vi.fn(),
    process: vi.fn(),
    cancel: vi.fn(),
  };
  const sse: { onEvent?: (e: ServerEvent) => void; onStatus?: (open: boolean) => void } = {};
  const subscribeEvents = vi.fn((onEvent: (e: ServerEvent) => void, onStatus?: (open: boolean) => void) => {
    sse.onEvent = onEvent;
    sse.onStatus = onStatus;
    return vi.fn();
  });
  return { engine, api, sse, subscribeEvents };
});

vi.mock('../api/client', () => ({ api: h.api, subscribeEvents: h.subscribeEvents }));
vi.mock('../audio/engine', () => ({ engine: h.engine }));

import { __resetLibraryInternals, RECONNECT_BACKOFF_MS, useLibrary } from '../state/library';
import { useToasts } from './notify';

const initialState = useLibrary.getState();

const songA = makeSong({ id: 'a', title: 'A', created_at: '2026-11-10T10:00:00Z', stems: ['vocals', 'drums'] });
const songB = makeSong({ id: 'b', title: 'B', created_at: '2026-11-12T10:00:00Z', stems: ['vocals'] });
const scoreA = makeScore({ songId: 'a', bpm: 100 });
const scoreB = makeScore({ songId: 'b', bpm: 140 });

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  __resetLibraryInternals();
  useLibrary.setState(initialState, true);
  h.engine.reset();
  vi.clearAllMocks();
  localStorage.clear();
  useToasts.getState().dismissAll();
  h.api.listSongs.mockResolvedValue([songA, songB]);
  h.api.health.mockResolvedValue({ ok: true, version: '0.1.0' });
  h.api.getScore.mockImplementation(async (id: string) => (id === 'a' ? scoreA : scoreB));
});

afterEach(() => {
  vi.useRealTimers();
  __resetLibraryInternals();
});

describe('song list', () => {
  it('loads songs newest first, goes online and opens the event stream', async () => {
    await useLibrary.getState().init();
    const s = useLibrary.getState();
    expect(s.order).toEqual(['b', 'a']);
    expect(s.backend).toBe('online');
    expect(h.subscribeEvents).toHaveBeenCalledOnce();
    // Before the stream first opens the status bar says "Connecting…", not "Reconnecting…".
    expect(s.streamOpened).toBe(false);
    h.sse.onStatus?.(true);
    expect(useLibrary.getState().connected).toBe(true);
    expect(useLibrary.getState().streamOpened).toBe(true);
    h.sse.onStatus?.(false);
    expect(useLibrary.getState()).toMatchObject({ connected: false, streamOpened: true });
  });

  it('applies server events: song upsert, stage progress and deletion', async () => {
    await useLibrary.getState().init();
    const c = makeSong({ id: 'c', title: 'C', created_at: '2026-11-13T00:00:00Z' });
    h.sse.onEvent?.({ type: 'song', song: c });
    expect(useLibrary.getState().order).toEqual(['c', 'b', 'a']);

    const running = stage({ status: 'running', progress: 0.5, message: 'Separating (chunk 3/6)' });
    h.sse.onEvent?.({ type: 'stage', song_id: 'a', stage: 'separate', state: running });
    expect(useLibrary.getState().songs.a.stages.separate).toEqual(running);
    // Events for unknown songs are ignored rather than inventing a record.
    h.sse.onEvent?.({ type: 'stage', song_id: 'zzz', stage: 'separate', state: running });
    expect(useLibrary.getState().songs.zzz).toBeUndefined();

    useLibrary.getState().select('c');
    h.sse.onEvent?.({ type: 'deleted', song_id: 'c' });
    expect(useLibrary.getState().order).toEqual(['b', 'a']);
    expect(useLibrary.getState().selectedId).toBeNull();
  });

  it('reopens the song that was selected last time', async () => {
    localStorage.setItem('overtone.selectedSong.v1', 'a');
    await useLibrary.getState().init();
    expect(useLibrary.getState().selectedId).toBe('a');
    await vi.waitFor(() => expect(h.engine.load).toHaveBeenCalledWith('a', { stems: ['vocals', 'drums'], duration: songA.duration_s }));
  });
});

describe('backend connection', () => {
  it('goes offline when the API fails and recovers with backoff', async () => {
    vi.useFakeTimers();
    h.api.listSongs.mockRejectedValueOnce(new Error('Bad Gateway'));
    h.api.health.mockRejectedValueOnce(new Error('connection refused'));
    await useLibrary.getState().init();
    expect(useLibrary.getState().backend).toBe('offline');
    expect(useLibrary.getState().error).toBe('Bad Gateway');

    // First retry: health still down.
    await vi.advanceTimersByTimeAsync(RECONNECT_BACKOFF_MS[0]);
    expect(h.api.health).toHaveBeenCalledTimes(1);
    expect(useLibrary.getState().backend).toBe('offline');

    // Second retry (longer backoff): back up → list refreshed and stream reopened.
    await vi.advanceTimersByTimeAsync(RECONNECT_BACKOFF_MS[1]);
    expect(useLibrary.getState().backend).toBe('online');
    expect(useLibrary.getState().order).toEqual(['b', 'a']);
    expect(h.subscribeEvents.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('retry() checks immediately', async () => {
    h.api.listSongs.mockRejectedValueOnce(new Error('down'));
    await useLibrary.getState().init();
    expect(useLibrary.getState().backend).toBe('offline');
    await useLibrary.getState().retry();
    expect(useLibrary.getState().backend).toBe('online');
  });

  it('resyncs the list after the event stream drops and reconnects', async () => {
    await useLibrary.getState().init();
    h.sse.onStatus?.(true);
    expect(h.api.listSongs).toHaveBeenCalledTimes(1);
    h.sse.onStatus?.(false);
    expect(useLibrary.getState().connected).toBe(false);
    h.sse.onStatus?.(true); // EventSource reconnected by itself
    await tick();
    expect(h.api.listSongs).toHaveBeenCalledTimes(2);
  });
});

describe('selection and the audio engine', () => {
  it('loads the audio, then pushes the beat grid and guide notes of the score', async () => {
    await useLibrary.getState().init();
    useLibrary.getState().select('a');
    await vi.waitFor(() => expect(h.engine.setBeatGrid).toHaveBeenCalledOnce());
    const [beats, downbeats] = h.engine.setBeatGrid.mock.calls[0];
    expect(beats).toEqual(scoreA.bars.flatMap((b) => b.beats_s));
    expect(downbeats).toEqual(scoreA.bars.map((b) => b.beats_s[0]));
    expect(h.engine.setGuideNotes).toHaveBeenCalledWith(
      scoreA.melody.map((n) => ({ start_s: n.start_s, end_s: n.end_s, midi: n.midi })),
    );
    expect(useLibrary.getState().scores.a).toBe(scoreA);
  });

  it('only lets the latest selection reach the engine when selections race', async () => {
    await useLibrary.getState().init();
    const gateA = deferred();
    h.engine.loadImpl = (id) => (id === 'a' ? gateA.promise : Promise.resolve());
    useLibrary.getState().select('a');
    useLibrary.getState().select('b');
    await vi.waitFor(() => expect(h.engine.setBeatGrid).toHaveBeenCalledOnce());
    gateA.resolve(); // A's slow load finishes last
    await tick();
    await tick();
    expect(h.engine.setBeatGrid).toHaveBeenCalledOnce();
    expect(h.engine.setBeatGrid.mock.calls[0][0]).toEqual(scoreB.bars.flatMap((b) => b.beats_s));
  });

  it('opening the open song again retries audio that failed to load', async () => {
    await useLibrary.getState().init();
    // Like the real engine: a failed load resolves and records the error in its state.
    h.engine.load.mockImplementationOnce(async (id: string) => {
      h.engine.setState({ songId: id, loading: false, loaded: false, error: 'Could not load the song audio: HTTP 500' });
    });
    useLibrary.getState().select('a');
    await vi.waitFor(() => expect(h.engine.load).toHaveBeenCalledTimes(1));
    useLibrary.getState().select('a');
    await vi.waitFor(() => expect(h.engine.load).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(h.engine.getState().loaded).toBe(true));
    // A healthy open song is not reloaded.
    useLibrary.getState().select('a');
    await tick();
    expect(h.engine.load).toHaveBeenCalledTimes(2);
  });

  it('waits for ingest before loading audio, then loads when it finishes', async () => {
    const pending = makeSong({
      id: 'p',
      title: 'P',
      created_at: '2026-11-14T00:00:00Z',
      status: 'processing',
      stages: processingStages('ingest', 0.3),
      stems: [],
      has_score: false,
    });
    h.api.listSongs.mockResolvedValue([pending]);
    await useLibrary.getState().init();
    useLibrary.getState().select('p');
    await tick();
    expect(h.engine.load).not.toHaveBeenCalled();
    expect(h.engine.unload).toHaveBeenCalled();

    const done = stage({ status: 'done', progress: 1, started_at: '2026-11-14T00:00:01Z', finished_at: '2026-11-14T00:00:03Z' });
    h.sse.onEvent?.({ type: 'stage', song_id: 'p', stage: 'ingest', state: done });
    await vi.waitFor(() => expect(h.engine.load).toHaveBeenCalledWith('p', { stems: [], duration: pending.duration_s }));
  });

  it('adds stems that appear after separation, once', async () => {
    await useLibrary.getState().init();
    useLibrary.getState().select('b');
    await vi.waitFor(() => expect(h.engine.getState().loaded).toBe(true));
    const withStems = { ...useLibrary.getState().songs.b, stems: ['vocals', 'drums', 'bass'] };
    h.sse.onEvent?.({ type: 'song', song: withStems });
    h.sse.onEvent?.({ type: 'song', song: { ...withStems } }); // a second update before decoding finished
    await vi.waitFor(() => expect(h.engine.getState().availableStems).toContain('bass'));
    expect(h.engine.addStems).toHaveBeenCalledOnce();
    expect(h.engine.addStems).toHaveBeenCalledWith(['drums', 'bass']);
  });

  it('refetches the score when the score stage finishes again', async () => {
    await useLibrary.getState().init();
    useLibrary.getState().select('a');
    await vi.waitFor(() => expect(useLibrary.getState().scores.a).toBe(scoreA));
    const rebuilt = makeScore({ songId: 'a', bpm: 50 });
    h.api.getScore.mockResolvedValue(rebuilt);
    const song = useLibrary.getState().songs.a;
    h.sse.onEvent?.({
      type: 'song',
      song: { ...song, stages: { ...song.stages, score: { ...song.stages.score, finished_at: '2026-11-12T15:00:00Z' } } },
    });
    await vi.waitFor(() => expect(useLibrary.getState().scores.a).toBe(rebuilt));
    await vi.waitFor(() => expect(h.engine.setBeatGrid).toHaveBeenCalledTimes(2));
  });
});

describe('score cache', () => {
  it('a forced reload while a fetch is in flight wins over the older response', async () => {
    await useLibrary.getState().init();
    const first = deferred<Score>();
    const second = makeScore({ songId: 'a', bpm: 77 });
    h.api.getScore.mockImplementationOnce(() => first.promise).mockImplementationOnce(async () => second);
    const p1 = useLibrary.getState().loadScore('a');
    const p2 = useLibrary.getState().loadScore('a', true);
    expect(await p2).toBe(second);
    first.resolve(scoreA); // stale response arrives late
    await p1;
    expect(useLibrary.getState().scores.a).toBe(second);
    expect(useLibrary.getState().scoreLoading.a).toBe(false);
  });

  it('keeps the previous score when a refetch fails', async () => {
    await useLibrary.getState().init();
    await useLibrary.getState().loadScore('a');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.api.getScore.mockRejectedValueOnce(new Error('rebuilding'));
    expect(await useLibrary.getState().loadScore('a', true)).toBe(scoreA);
    expect(useLibrary.getState().scores.a).toBe(scoreA);
  });

  it('refetches a song whose score was built while another song was open', async () => {
    // Import-like scenario: P is opened while it has no score yet, the user switches
    // to A, P finishes in the background, then the user opens P again.
    const p = makeSong({
      id: 'p',
      title: 'P',
      created_at: '2026-11-14T00:00:00Z',
      status: 'processing',
      stages: processingStages('rhythm', 0.5),
      has_score: false,
    });
    h.api.listSongs.mockResolvedValue([p, songA]);
    const scoreP = makeScore({ songId: 'p', bpm: 120 });
    h.api.getScore.mockImplementation(async (id: string) => (id === 'p' ? scoreP : scoreA));
    await useLibrary.getState().init();
    useLibrary.getState().select('p');
    await vi.waitFor(() => expect(useLibrary.getState().scores.p).toBeNull());
    useLibrary.getState().select('a');
    await vi.waitFor(() => expect(useLibrary.getState().scores.a).toBe(scoreA));

    const finished = makeSong({ ...p, status: 'ready', stages: { ...p.stages, ...songA.stages }, has_score: true });
    h.sse.onEvent?.({ type: 'song', song: finished });
    // The cached "no score" of the song that is not open is dropped at once…
    expect(useLibrary.getState().scores.p).toBeUndefined();
    useLibrary.getState().select('p');
    // …and opening it again fetches the new score.
    await vi.waitFor(() => expect(useLibrary.getState().scores.p).toBe(scoreP));
    await vi.waitFor(() =>
      expect(h.engine.setBeatGrid).toHaveBeenLastCalledWith(
        scoreP.bars.flatMap((b) => b.beats_s),
        scoreP.bars.map((b) => b.beats_s[0]),
      ),
    );
  });

  it('a request made for an older build is not reused for a newer one', async () => {
    await useLibrary.getState().init();
    const first = deferred<Score>();
    const newer = makeScore({ songId: 'a', bpm: 61 });
    h.api.getScore.mockImplementationOnce(() => first.promise).mockImplementationOnce(async () => newer);
    const p1 = useLibrary.getState().loadScore('a');
    // The backend rebuilds the score while the first request is in flight.
    const song = useLibrary.getState().songs.a;
    useLibrary.setState({
      songs: { ...useLibrary.getState().songs, a: { ...song, stages: { ...song.stages, score: { ...song.stages.score, finished_at: '2026-11-12T17:00:00Z' } } } },
    });
    const p2 = useLibrary.getState().loadScore('a');
    expect(p2).not.toBe(p1);
    expect(await p2).toBe(newer);
    first.resolve(scoreA);
    await p1;
    expect(useLibrary.getState().scores.a).toBe(newer);
    // And the cache now matches the current build: no further request.
    await useLibrary.getState().loadScore('a');
    expect(h.api.getScore).toHaveBeenCalledTimes(2);
  });

  it('starts fetching the score while the audio is still loading', async () => {
    await useLibrary.getState().init();
    const audio = deferred();
    h.engine.loadImpl = () => audio.promise;
    useLibrary.getState().select('a');
    await vi.waitFor(() => expect(h.api.getScore).toHaveBeenCalledWith('a'));
    await vi.waitFor(() => expect(useLibrary.getState().scores.a).toBe(scoreA));
    // The beat grid needs the loaded audio: it is pushed once the engine is ready.
    expect(h.engine.setBeatGrid).not.toHaveBeenCalled();
    audio.resolve();
    await vi.waitFor(() => expect(h.engine.setBeatGrid).toHaveBeenCalledOnce());
  });

  it('records "no score" without fetching when the song has none', async () => {
    const bare: Song = { ...songA, id: 'n', has_score: false };
    h.api.listSongs.mockResolvedValue([bare]);
    await useLibrary.getState().init();
    expect(await useLibrary.getState().loadScore('n')).toBeNull();
    expect(h.api.getScore).not.toHaveBeenCalled();
    expect(useLibrary.getState().scores.n).toBeNull();
  });
});

describe('uploads', () => {
  it('reports progress, adds and selects the new song, and keeps failures with a toast', async () => {
    await useLibrary.getState().init();
    const created = makeSong({ id: 'new', title: 'New', created_at: '2026-11-15T00:00:00Z', status: 'queued' });
    h.api.uploadSong
      .mockImplementationOnce(async (_file: File, opts: { onProgress?: (p: number) => void }) => {
        opts.onProgress?.(0.5);
        expect(useLibrary.getState().uploads[0]).toMatchObject({ name: 'good.wav', progress: 0.5, error: null });
        return created;
      })
      .mockRejectedValueOnce(new Error('ffmpeg could not decode bad.mp3'));
    const files = [new File(['x'], 'good.wav'), new File(['y'], 'bad.mp3')];
    await useLibrary.getState().upload(files, { quality: 'fast', language: 'en' });

    expect(h.api.uploadSong.mock.calls[0][1]).toMatchObject({ quality: 'fast', language: 'en' });
    const s = useLibrary.getState();
    expect(s.order[0]).toBe('new');
    expect(s.selectedId).toBe('new');
    expect(s.uploads).toHaveLength(1);
    expect(s.uploads[0]).toMatchObject({ name: 'bad.mp3', error: 'ffmpeg could not decode bad.mp3' });
    expect(useToasts.getState().toasts.at(-1)).toMatchObject({ kind: 'error', title: "Couldn't import bad.mp3" });

    useLibrary.getState().dismissUpload(s.uploads[0].id);
    expect(useLibrary.getState().uploads).toEqual([]);
  });

  it('cancels an upload that is sending and one waiting its turn, without error toasts', async () => {
    await useLibrary.getState().init();
    const third = makeSong({ id: 'third', title: 'Third', created_at: '2026-11-16T00:00:00Z', status: 'queued' });
    h.api.uploadSong.mockImplementation(
      (file: File, opts: { signal?: AbortSignal; onProgress?: (p: number) => void }) =>
        new Promise((resolve, reject) => {
          if (file.name === 'third.wav') return resolve(third);
          opts.onProgress?.(0.3);
          // Like the XHR client: an aborted upload rejects with "Upload cancelled".
          opts.signal?.addEventListener('abort', () => reject(new Error('Upload cancelled')));
        }),
    );
    const files = [new File(['a'], 'big.wav'), new File(['b'], 'next.wav'), new File(['c'], 'third.wav')];
    const done = useLibrary.getState().upload(files);
    await vi.waitFor(() => expect(useLibrary.getState().uploads[0].progress).toBe(0.3));
    const [big, next] = useLibrary.getState().uploads;
    useLibrary.getState().cancelUpload(next.id); // not started yet
    useLibrary.getState().cancelUpload(big.id); // sending
    await done;
    expect(h.api.uploadSong.mock.calls.map(([f]) => (f as File).name)).toEqual(['big.wav', 'third.wav']);
    expect(useLibrary.getState().uploads).toEqual([]);
    expect(useLibrary.getState().selectedId).toBe('third');
    expect(useToasts.getState().toasts.filter((t) => t.kind === 'error')).toEqual([]);
  });
});

/** PATCH like the real backend: merge only the override fields sent, optionally rebuilding the score. */
function backendPatch(opts: { rebuilds: boolean }) {
  return async (id: string, patch: { overrides?: Partial<Song['overrides']>; title?: string }) => {
    const song = useLibrary.getState().songs[id];
    const next: Song = { ...song, ...(patch.title ? { title: patch.title } : {}) };
    if (patch.overrides) next.overrides = { ...song.overrides, ...patch.overrides };
    if (opts.rebuilds) {
      next.stages = { ...song.stages, score: { ...song.stages.score, status: 'done', finished_at: '2026-11-12T16:00:00Z' } };
    }
    return next;
  };
}

describe('edits', () => {
  it('quick fixes PATCH only the changed fields and let the backend rebuild the score once', async () => {
    await useLibrary.getState().init();
    useLibrary.getState().select('a');
    await vi.waitFor(() => expect(useLibrary.getState().scores.a).toBe(scoreA));
    const halved = makeScore({ songId: 'a', bpm: 50 });
    h.api.getScore.mockResolvedValue(halved);
    h.api.patchSong.mockImplementation(backendPatch({ rebuilds: true }));
    await useLibrary.getState().setOverrides('a', { tempo_multiplier: 0.5 });
    // Only the field that changed: chord/lyric edits stored on the server are never overwritten.
    expect(h.api.patchSong).toHaveBeenCalledWith('a', { overrides: { tempo_multiplier: 0.5 } });
    // The PATCH rebuilt the score: no second rebuild through /process.
    expect(h.api.process).not.toHaveBeenCalled();
    expect(useLibrary.getState().songs.a.overrides).toEqual({ ...songA.overrides, tempo_multiplier: 0.5 });
    // The rebuilt score is fetched exactly once, even when the event stream reports the same rebuild later.
    await vi.waitFor(() => expect(useLibrary.getState().scores.a).toBe(halved));
    h.sse.onEvent?.({ type: 'song', song: { ...useLibrary.getState().songs.a } });
    await tick();
    expect(h.api.getScore.mock.calls.filter(([id]) => id === 'a')).toHaveLength(2); // initial + rebuilt
  });

  it('never queues a second rebuild through /process (the PATCH rebuilds the score itself)', async () => {
    await useLibrary.getState().init();
    const trail: string[] = [];
    const off = useLibrary.subscribe((s) => {
      const st = s.songs.a?.status;
      if (st && trail.at(-1) !== st) trail.push(st);
    });
    // Even an answer that does not show the rebuild (the score is unchanged) asks for nothing more.
    h.api.patchSong.mockImplementation(backendPatch({ rebuilds: false }));
    await useLibrary.getState().setOverrides('a', { downbeat_shift: 1 });
    off();
    expect(h.api.patchSong).toHaveBeenCalledTimes(1);
    expect(h.api.process).not.toHaveBeenCalled();
    expect(useLibrary.getState().songs.a.overrides.downbeat_shift).toBe(1);
    // The song never went back to queued/processing.
    expect(trail.filter((s) => s === 'queued' || s === 'processing')).toEqual([]);
  });

  it('keeps chord edits another panel stored meanwhile', async () => {
    await useLibrary.getState().init();
    // The server already holds a chord edit this client has not heard about yet.
    const serverOverrides = { ...songA.overrides, chord_edits: [{ tick: 960, symbol: 'Am7' }] };
    h.api.patchSong.mockImplementation(async (id: string, patch: { overrides: Partial<Song['overrides']> }) => ({
      ...useLibrary.getState().songs[id],
      overrides: { ...serverOverrides, ...patch.overrides },
      stages: { ...songA.stages, score: { ...songA.stages.score, finished_at: '2026-11-12T16:00:00Z' } },
    }));
    await useLibrary.getState().setOverrides('a', { key: { tonic: 'A', mode: 'minor' } });
    expect(h.api.patchSong.mock.calls[0][1]).toEqual({ overrides: { key: { tonic: 'A', mode: 'minor' } } });
    expect(useLibrary.getState().songs.a.overrides.chord_edits).toEqual([{ tick: 960, symbol: 'Am7' }]);
  });

  it('does not queue an extra rebuild while the pipeline is running', async () => {
    const busy = makeSong({ id: 'busy', status: 'processing', stages: processingStages('lyrics', 0.4) });
    h.api.listSongs.mockResolvedValue([busy]);
    await useLibrary.getState().init();
    h.api.patchSong.mockImplementation(backendPatch({ rebuilds: false }));
    await useLibrary.getState().setOverrides('busy', { downbeat_shift: 1 });
    expect(h.api.process).not.toHaveBeenCalled();
  });

  it('remove deletes on the server and clears the selection', async () => {
    await useLibrary.getState().init();
    h.api.deleteSong.mockResolvedValue(undefined);
    useLibrary.getState().select('a');
    await useLibrary.getState().remove('a');
    expect(h.api.deleteSong).toHaveBeenCalledWith('a');
    expect(useLibrary.getState().order).toEqual(['b']);
    expect(useLibrary.getState().selectedId).toBeNull();
    expect(h.engine.unload).toHaveBeenCalled();
    expect(localStorage.getItem('overtone.selectedSong.v1')).toBeNull();
  });
});
