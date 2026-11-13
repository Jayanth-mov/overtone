/**
 * Song library + current-song session state.
 * Owner: shell module. Other modules read it (useLibrary) and call its actions.
 *
 * Responsibilities:
 * - keep the song list in sync with the backend (REST + server-sent events),
 *   and track whether the backend is reachable (`backend`) and whether live
 *   updates are flowing (`connected`); reconnect with backoff when either drops
 * - track the selected song (remembered across reloads), fetch and cache its score.
 *   A cached score is tied to the build it came from (the song's `has_score` and
 *   score-stage finish time), so a song whose score was (re)built while another
 *   song was open is refetched when it is opened again.
 * - load the selected song into the audio engine, add stems when separation
 *   finishes, and push the beat grid + melody guide notes into the engine.
 *   The score is fetched while the audio decodes, not after. Rapid re-selection
 *   is race-safe: only the latest selection reaches the engine.
 */
import { create } from 'zustand';
import { api, subscribeEvents } from '../api/client';
import { engine } from '../audio/engine';
import { errorMessage, notify } from '../shell/notify';
import type { Quality, Score, ScoreOverrides, ServerEvent, Song, SongPatch, StageName } from '../score/types';

export type BackendStatus = 'connecting' | 'online' | 'offline';

export interface UploadItem {
  id: string; // client-side id
  name: string;
  size: number; // bytes
  progress: number; // 0..1
  error: string | null;
}

export interface UploadOptions {
  quality?: Quality;
  language?: string | null;
}

export interface LibraryState {
  songs: Record<string, Song>;
  /** Song ids, newest first. */
  order: string[];
  selectedId: string | null;
  scores: Record<string, Score | null | undefined>; // undefined = not fetched, null = none yet
  scoreLoading: Record<string, boolean>;
  uploads: UploadItem[];
  /** True while the live-update stream (server-sent events) is open. */
  connected: boolean;
  /** True once the live-update stream has opened at least once (so a closed stream means "reconnecting"). */
  streamOpened: boolean;
  /** Whether the REST API answered recently: 'connecting' until the first answer. */
  backend: BackendStatus;
  initialized: boolean;
  /** Last REST error (e.g. why the song list could not be loaded). */
  error: string | null;

  init(): Promise<void>;
  refresh(): Promise<void>;
  /** Re-check the backend now (offline banner "Retry"). */
  retry(): Promise<void>;
  select(id: string | null): void;
  upload(files: File[], opts?: UploadOptions): Promise<void>;
  /** Remove a finished/failed upload row. */
  dismissUpload(id: string): void;
  /** Stop an upload that is still sending (or waiting its turn); its row disappears. */
  cancelUpload(id: string): void;
  patch(id: string, patch: SongPatch): Promise<void>;
  /**
   * Apply score quick-fixes. Only the given fields are sent; the backend merges
   * them into the song's overrides and rebuilds the score (spec §5).
   */
  setOverrides(id: string, patch: Partial<ScoreOverrides>): Promise<void>;
  remove(id: string): Promise<void>;
  reprocess(id: string, stages?: StageName[], force?: boolean): Promise<void>;
  cancel(id: string): Promise<void>;
  loadScore(id: string, force?: boolean): Promise<Score | null>;
}

const SELECTED_KEY = 'overtone.selectedSong.v1';
/** Reconnect delays after the backend or the event stream drops. */
export const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];

function sortOrder(songs: Record<string, Song>): string[] {
  return Object.values(songs)
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? -1 : 1))
    .map((s) => s.id);
}

function loadSavedSelection(): string | null {
  try {
    return localStorage.getItem(SELECTED_KEY);
  } catch {
    return null;
  }
}

function saveSelection(id: string | null) {
  try {
    if (id) localStorage.setItem(SELECTED_KEY, id);
    else localStorage.removeItem(SELECTED_KEY);
  } catch {
    /* storage unavailable */
  }
}

/**
 * Which build of a song's score a cached copy belongs to. It changes whenever
 * the backend (re)builds score.json, because every build finishes the `score`
 * stage again (a new `finished_at`).
 */
export function scoreStamp(song: Song | undefined): string {
  if (!song) return '';
  return song.has_score ? `built@${song.stages?.score?.finished_at ?? ''}` : 'none';
}

let uploadSeq = 0;
let selectionRestored = false;
const scoreSeq: Record<string, number> = {};
/** The request in flight per song, with the build (stamp) it was made for. */
const scoreInflight: Record<string, { stamp: string; promise: Promise<Score | null> } | undefined> = {};
/** scoreStamp() of the song when its cached score (or "none") was fetched. */
const scoreStamps: Record<string, string> = {};
/** Abort handles of the uploads that are sending right now, by upload row id. */
const uploadAborts = new Map<string, AbortController>();

export const useLibrary = create<LibraryState>((set, get) => ({
  songs: {},
  order: [],
  selectedId: null,
  scores: {},
  scoreLoading: {},
  uploads: [],
  connected: false,
  streamOpened: false,
  backend: 'connecting',
  initialized: false,
  error: null,

  async init() {
    if (get().initialized) return;
    set({ initialized: true });
    await get().refresh();
    openEventStream();
  },

  async refresh() {
    try {
      const list = await api.listSongs();
      const songs = Object.fromEntries(list.map((s) => [s.id, s]));
      const prevSongs = get().songs;
      set({ songs, order: sortOrder(songs), error: null, backend: 'online' });
      if (!selectionRestored) {
        // First successful load: reopen the song that was open last time.
        selectionRestored = true;
        const saved = loadSavedSelection();
        if (!get().selectedId && saved && songs[saved]) get().select(saved);
      }
      const sel = get().selectedId;
      if (sel && !songs[sel]) get().select(null);
      else if (sel && songs[sel] && prevSongs[sel] && prevSongs[sel] !== songs[sel]) {
        void onSelectedSongChanged(prevSongs[sel], songs[sel]);
      }
    } catch (err) {
      set({ error: errorMessage(err), backend: 'offline' });
      scheduleReconnect();
    }
  },

  async retry() {
    clearReconnect();
    reconnectAttempt = 0;
    await get().refresh();
    if (get().backend === 'online' && !get().connected) openEventStream();
  },

  select(id) {
    if (get().selectedId === id) {
      // Opening the open song again retries its audio if loading it failed.
      const st = engine.getState();
      if (id && st.songId === id && !st.loaded && !st.loading && st.error) void syncEngineWithSelection();
      return;
    }
    set({ selectedId: id });
    saveSelection(id);
    void syncEngineWithSelection();
  },

  async upload(files, opts = {}) {
    if (files.length === 0) return;
    const items: UploadItem[] = files.map((f) => ({
      id: `u${++uploadSeq}-${Date.now().toString(36)}`,
      name: f.name,
      size: f.size,
      progress: 0,
      error: null,
    }));
    set((s) => ({ uploads: [...s.uploads, ...items] }));
    let lastSong: Song | null = null;
    const removeItem = (clientId: string) => set((s) => ({ uploads: s.uploads.filter((u) => u.id !== clientId) }));
    // One at a time: the backend queues each song's pipeline anyway, and
    // sequential uploads give each file the full bandwidth and clear progress.
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const clientId = items[i].id;
      if (!get().uploads.some((u) => u.id === clientId)) continue; // cancelled while waiting its turn
      const abort = new AbortController();
      uploadAborts.set(clientId, abort);
      try {
        const song = await api.uploadSong(file, {
          quality: opts.quality,
          language: opts.language,
          signal: abort.signal,
          onProgress: (p) =>
            set((s) => ({ uploads: s.uploads.map((u) => (u.id === clientId ? { ...u, progress: p } : u)) })),
        });
        upsertSong(song);
        removeItem(clientId);
        lastSong = song;
      } catch (err) {
        if (abort.signal.aborted) {
          removeItem(clientId); // the user cancelled it: no error to report
          continue;
        }
        const message = errorMessage(err);
        set((s) => ({ uploads: s.uploads.map((u) => (u.id === clientId ? { ...u, error: message } : u)) }));
        notify({ kind: 'error', title: `Couldn't import ${file.name}`, message });
      } finally {
        uploadAborts.delete(clientId);
      }
    }
    if (lastSong) get().select(lastSong.id);
  },

  dismissUpload(id) {
    set((s) => ({ uploads: s.uploads.filter((u) => u.id !== id) }));
  },

  cancelUpload(id) {
    const abort = uploadAborts.get(id);
    if (abort) abort.abort(); // the upload loop removes the row
    else set((s) => ({ uploads: s.uploads.filter((u) => u.id !== id) }));
  },

  async patch(id, patch) {
    const song = await api.patchSong(id, patch);
    upsertSong(song);
  },

  async setOverrides(id, patch) {
    if (!get().songs[id]) throw new Error('Song not found');
    // Send only the fields that change: the backend merges them into the stored
    // overrides, so chord or lyric edits made elsewhere at the same moment are
    // never overwritten by this client's (possibly stale) copy of the others.
    // The PATCH also rebuilds score.json before it answers (and a running
    // pipeline rebuilds it after every stage anyway), so there is nothing else to
    // ask for: a /process call would only queue the song and build it twice.
    upsertSong(await api.patchSong(id, { overrides: { ...patch } }));
  },

  async remove(id) {
    await api.deleteSong(id);
    removeSong(id);
  },

  async reprocess(id, stages, force = true) {
    const song = await api.process(id, { stages: stages ?? null, force });
    upsertSong(song);
  },

  async cancel(id) {
    const song = await api.cancel(id);
    upsertSong(song);
  },

  loadScore(id, force = false) {
    const cached = get().scores[id];
    const stamp = scoreStamp(get().songs[id]);
    // A cached score (or a cached "none yet") is only good for the build it came from.
    if (!force && cached !== undefined && scoreStamps[id] === stamp) return Promise.resolve(cached ?? null);
    const inflight = scoreInflight[id];
    if (!force && inflight && inflight.stamp === stamp) return inflight.promise;

    const seq = (scoreSeq[id] = (scoreSeq[id] ?? 0) + 1);
    const isLatest = () => scoreSeq[id] === seq;
    set((s) => ({ scoreLoading: { ...s.scoreLoading, [id]: true } }));
    const request = (async (): Promise<Score | null> => {
      try {
        const song = get().songs[id];
        const score = song?.has_score ? await api.getScore(id) : null;
        if (!isLatest()) return get().scores[id] ?? null; // superseded by a newer request
        // Tie the result to the build that was current when it was requested: if the
        // score was rebuilt meanwhile, the stamps differ and the next load refetches.
        scoreStamps[id] = stamp;
        set((s) => ({ scores: { ...s.scores, [id]: score } }));
        pushScoreIfCurrent(id);
        return score;
      } catch (err) {
        if (!isLatest()) return get().scores[id] ?? null;
        // Keep a previously loaded score (e.g. a rebuild is in progress); otherwise record "none".
        // No stamp is recorded, so the next load tries again.
        const previous = get().scores[id];
        if (previous === undefined) set((s) => ({ scores: { ...s.scores, [id]: null } }));
        console.warn(`score for ${id} could not be loaded:`, errorMessage(err));
        return previous ?? null;
      } finally {
        if (isLatest()) {
          set((s) => ({ scoreLoading: { ...s.scoreLoading, [id]: false } }));
          delete scoreInflight[id];
        }
      }
    })();
    scoreInflight[id] = { stamp, promise: request };
    return request;
  },
}));

// --------------------------------------------------------------------------- //
// Song list bookkeeping
// --------------------------------------------------------------------------- //

function upsertSong(song: Song) {
  const prev = useLibrary.getState().songs[song.id];
  const selected = useLibrary.getState().selectedId === song.id;
  // A song that is not open had its score rebuilt: forget the cached copy (it is
  // refetched when the song is opened); the open song's score is refetched below.
  const staleScore =
    !selected && useLibrary.getState().scores[song.id] !== undefined && scoreStamps[song.id] !== scoreStamp(song);
  useLibrary.setState((s) => {
    const songs = { ...s.songs, [song.id]: song };
    // Re-sort only when a song is new or its creation time changed.
    const order = prev && prev.created_at === song.created_at ? s.order : sortOrder(songs);
    if (!staleScore) return { songs, order };
    const scores = { ...s.scores };
    delete scores[song.id];
    return { songs, order, scores };
  });
  if (staleScore) delete scoreStamps[song.id];
  if (selected) void onSelectedSongChanged(prev, song);
}

function removeSong(id: string) {
  if (!useLibrary.getState().songs[id]) return;
  useLibrary.setState((s) => {
    const songs = { ...s.songs };
    delete songs[id];
    const scores = { ...s.scores };
    delete scores[id];
    return { songs, scores, order: s.order.filter((x) => x !== id) };
  });
  delete scoreStamps[id];
  if (useLibrary.getState().selectedId === id) useLibrary.getState().select(null);
}

function handleEvent(e: ServerEvent) {
  switch (e.type) {
    case 'song':
      upsertSong(e.song);
      break;
    case 'stage': {
      const song = useLibrary.getState().songs[e.song_id];
      if (song) upsertSong({ ...song, stages: { ...song.stages, [e.stage]: e.state } });
      break;
    }
    case 'deleted':
      removeSong(e.song_id);
      break;
  }
}

// --------------------------------------------------------------------------- //
// Backend connection: event stream + health checks with backoff
// --------------------------------------------------------------------------- //

let unsubscribeEvents: (() => void) | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let streamOpenedAt = 0;
/** Set when the stream drops: the next open resyncs the list over REST. */
let resyncOnOpen = false;

function openEventStream() {
  unsubscribeEvents?.();
  unsubscribeEvents = subscribeEvents(handleEvent, onStreamStatus);
}

function onStreamStatus(open: boolean) {
  const state = useLibrary.getState();
  if (open) {
    useLibrary.setState({ connected: true, streamOpened: true, backend: 'online' });
    streamOpenedAt = Date.now();
    clearReconnect();
    // After a reconnect, resync anything missed while disconnected.
    if (resyncOnOpen) {
      resyncOnOpen = false;
      void state.refresh();
    }
    return;
  }
  resyncOnOpen = true;
  // A stream that stayed up for a while starts its backoff from scratch.
  if (streamOpenedAt && Date.now() - streamOpenedAt > 10_000) reconnectAttempt = 0;
  streamOpenedAt = 0;
  if (state.connected) useLibrary.setState({ connected: false });
  scheduleReconnect();
}

function clearReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function scheduleReconnect() {
  if (reconnectTimer || typeof window === 'undefined') return;
  const delay = RECONNECT_BACKOFF_MS[Math.min(reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)];
  reconnectAttempt++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void checkBackendAndReconnect();
  }, delay);
}

async function checkBackendAndReconnect() {
  const state = useLibrary.getState();
  if (state.connected && state.backend === 'online') return;
  try {
    await api.health();
  } catch {
    useLibrary.setState({ backend: 'offline' });
    scheduleReconnect();
    return;
  }
  useLibrary.setState({ backend: 'online' });
  // Refresh over REST too, so the list stays current even if the stream cannot open.
  await state.refresh();
  resyncOnOpen = false;
  if (!useLibrary.getState().connected) openEventStream();
}

/** Test hook: forget connection timers, subscriptions and session bookkeeping. */
export function __resetLibraryInternals(): void {
  clearReconnect();
  unsubscribeEvents?.();
  unsubscribeEvents = null;
  reconnectAttempt = 0;
  streamOpenedAt = 0;
  resyncOnOpen = false;
  selectionRestored = false;
  syncSeq = 0;
  pushedScore = null;
  pendingStems.clear();
  for (const k of Object.keys(scoreSeq)) delete scoreSeq[k];
  for (const k of Object.keys(scoreInflight)) delete scoreInflight[k];
  for (const k of Object.keys(scoreStamps)) delete scoreStamps[k];
  uploadAborts.clear();
}

// --------------------------------------------------------------------------- //
// Audio engine session
// --------------------------------------------------------------------------- //

let syncSeq = 0;
const pendingStems = new Set<string>();
let pushedScore: Score | null = null;

/** Load the selected song into the engine (or unload when nothing is selected). */
async function syncEngineWithSelection() {
  const seq = ++syncSeq;
  pushedScore = null;
  pendingStems.clear();
  const { selectedId, songs } = useLibrary.getState();
  const song = selectedId ? songs[selectedId] : null;
  if (!song) {
    engine.unload();
    return;
  }
  // Fetch the score while the audio downloads and decodes: the panels that show
  // it (Properties, Markers, Sheet, Chords…) need not wait for the audio.
  const scoreReady = useLibrary.getState().loadScore(song.id);
  if (song.stages.ingest.status !== 'done') {
    engine.unload();
    return;
  }
  try {
    // The engine reports load failures in its own state (shown in the status bar);
    // a rejection here would be unexpected, so it gets a toast.
    await engine.load(song.id, { stems: song.stems, duration: song.duration_s });
  } catch (err) {
    if (seq === syncSeq) {
      notify({ kind: 'error', title: `Couldn't load audio for “${song.title}”`, message: errorMessage(err) });
    }
    return;
  }
  if (seq !== syncSeq) return; // the selection changed while the audio was loading
  await scoreReady;
  if (seq !== syncSeq) return;
  pushScoreIfCurrent(song.id);
}

/** React to updates of the selected song: ingest finished, new stems, new score. */
async function onSelectedSongChanged(prev: Song | undefined, song: Song) {
  const st = engine.getState();
  const ingestDone = song.stages.ingest.status === 'done';
  const ingestJustFinished =
    ingestDone &&
    (prev?.stages.ingest.status !== 'done' || prev?.stages.ingest.finished_at !== song.stages.ingest.finished_at);
  if (ingestJustFinished || (ingestDone && st.songId !== song.id && !st.loading)) {
    await syncEngineWithSelection();
    return;
  }
  if (st.songId === song.id && st.loaded) {
    const newStems = song.stems.filter((s) => !st.availableStems.includes(s) && !pendingStems.has(s));
    if (newStems.length > 0) {
      newStems.forEach((s) => pendingStems.add(s));
      try {
        await engine.addStems(newStems);
      } catch (err) {
        notify({ kind: 'warn', title: 'Some stems could not be loaded', message: errorMessage(err) });
      } finally {
        newStems.forEach((s) => pendingStems.delete(s));
      }
    }
  }
  const scoreChanged =
    song.has_score &&
    (prev?.has_score !== song.has_score ||
      (song.stages.score.status === 'done' && prev?.stages.score.finished_at !== song.stages.score.finished_at));
  // Not forced: the cache knows which build it holds, so the PATCH response and the
  // event stream reporting the same rebuild (in either order) fetch it only once.
  if (scoreChanged) await useLibrary.getState().loadScore(song.id);
}

/** Push the selected song's score into the engine once both are ready (at most once per score). */
function pushScoreIfCurrent(songId: string) {
  const { selectedId, scores } = useLibrary.getState();
  const score = scores[songId];
  const st = engine.getState();
  if (!score || selectedId !== songId || st.songId !== songId || !st.loaded) return;
  if (pushedScore === score) return;
  pushedScore = score;
  const beats = score.bars.flatMap((b) => b.beats_s);
  const downbeats = score.bars.filter((b) => !b.pickup).map((b) => b.beats_s[0] ?? b.start_s);
  engine.setBeatGrid(beats, downbeats);
  engine.setGuideNotes(score.melody.map((n) => ({ start_s: n.start_s, end_s: n.end_s, midi: n.midi })));
}

/** Convenience selectors. */
export const selectSelectedSong = (s: LibraryState): Song | null => (s.selectedId ? (s.songs[s.selectedId] ?? null) : null);
export const selectSelectedScore = (s: LibraryState): Score | null =>
  s.selectedId ? (s.scores[s.selectedId] ?? null) : null;
