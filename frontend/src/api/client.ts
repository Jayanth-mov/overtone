/**
 * Typed client for the Overtone backend (docs/spec.md §5).
 * All paths are relative ("/api/..."), so the same build works behind the Vite
 * dev proxy and when the backend serves the built frontend.
 */
import type {
  LyricsFile,
  MelodyFile,
  BeatsFile,
  ChordsFile,
  KeyFile,
  NotesFile,
  PeaksResponse,
  ProcessRequest,
  Quality,
  Score,
  SectionsFile,
  ServerEvent,
  Song,
  SongPatch,
  SpectrogramMeta,
  SystemInfo,
} from '../score/types';

export const API_BASE = '/api';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, init);
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = await res.json();
      detail = typeof body?.detail === 'string' ? body.detail : JSON.stringify(body?.detail ?? body);
    } catch {
      /* not JSON */
    }
    throw new ApiError(res.status, detail || `HTTP ${res.status}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function jsonInit(method: string, body: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export type AnalysisName =
  | 'beats'
  | 'sections'
  | 'chords'
  | 'key'
  | 'melody'
  | 'lyrics'
  | `notes.${string}`;

export interface AnalysisMap {
  beats: BeatsFile;
  sections: SectionsFile;
  chords: ChordsFile;
  key: KeyFile;
  melody: MelodyFile;
  lyrics: LyricsFile;
}

export interface UploadOptions {
  quality?: Quality;
  language?: string | null;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

export const api = {
  health: () => request<{ ok: boolean; version: string }>('/health'),
  system: () => request<SystemInfo>('/system'),

  listSongs: () => request<Song[]>('/songs'),
  getSong: (id: string) => request<Song>(`/songs/${encodeURIComponent(id)}`),
  patchSong: (id: string, patch: SongPatch) => request<Song>(`/songs/${encodeURIComponent(id)}`, jsonInit('PATCH', patch)),
  deleteSong: (id: string) => request<void>(`/songs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  process: (id: string, req: ProcessRequest = {}) =>
    request<Song>(`/songs/${encodeURIComponent(id)}/process`, jsonInit('POST', req)),
  cancel: (id: string) => request<Song>(`/songs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),

  /** Upload a song file. Uses XHR so upload progress can be reported. */
  uploadSong(file: File, opts: UploadOptions = {}): Promise<Song> {
    return new Promise((resolve, reject) => {
      const form = new FormData();
      form.append('file', file, file.name);
      if (opts.quality) form.append('quality', opts.quality);
      if (opts.language) form.append('language', opts.language);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${API_BASE}/songs`);
      xhr.responseType = 'json';
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) opts.onProgress?.(e.loaded / e.total);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response as Song);
        else {
          const detail = (xhr.response && (xhr.response as { detail?: unknown }).detail) ?? xhr.statusText;
          reject(new ApiError(xhr.status, typeof detail === 'string' ? detail : JSON.stringify(detail)));
        }
      };
      xhr.onerror = () => reject(new ApiError(0, 'Network error while uploading'));
      xhr.onabort = () => reject(new ApiError(0, 'Upload cancelled'));
      opts.signal?.addEventListener('abort', () => xhr.abort());
      xhr.send(form);
    });
  },

  getScore: (id: string) => request<Score>(`/songs/${encodeURIComponent(id)}/score`),
  getAnalysis<K extends keyof AnalysisMap>(id: string, name: K): Promise<AnalysisMap[K]> {
    return request<AnalysisMap[K]>(`/songs/${encodeURIComponent(id)}/analysis/${name}`);
  },
  getNotes: (id: string, part: string) => request<NotesFile>(`/songs/${encodeURIComponent(id)}/analysis/notes.${part}`),

  getPeaks: (id: string, name: string) =>
    request<PeaksResponse>(`/songs/${encodeURIComponent(id)}/peaks/${encodeURIComponent(name)}`),
  getSpectrogramMeta: (id: string, name: string) =>
    request<SpectrogramMeta>(`/songs/${encodeURIComponent(id)}/spectrogram/${encodeURIComponent(name)}`),
  spectrogramTileUrl: (id: string, name: string, index: number) =>
    `${API_BASE}/songs/${encodeURIComponent(id)}/spectrogram/${encodeURIComponent(name)}/${index}.png`,

  /** `name` is "mix" or a stem name. */
  audioUrl: (id: string, name: string) =>
    name === 'mix'
      ? `${API_BASE}/songs/${encodeURIComponent(id)}/audio/mix`
      : `${API_BASE}/songs/${encodeURIComponent(id)}/audio/stems/${encodeURIComponent(name)}`,
  exportUrl: (id: string, format: 'midi' | 'musicxml' | 'chordpro') =>
    `${API_BASE}/songs/${encodeURIComponent(id)}/export/${format}`,
};

/** Decode a peaks payload into an Int8Array of [min, max] pairs (bin-major, channel-minor). */
export function decodePeaks(p: PeaksResponse): Int8Array {
  const bin = atob(p.data);
  const out = new Int8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = (bin.charCodeAt(i) << 24) >> 24;
  return out;
}

/**
 * Subscribe to server-sent events. Reconnects automatically (EventSource does).
 * Returns an unsubscribe function.
 */
export function subscribeEvents(
  onEvent: (e: ServerEvent) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  if (typeof EventSource === 'undefined') return () => {};
  const es = new EventSource(`${API_BASE}/events`);
  es.onopen = () => onStatus?.(true);
  es.onerror = () => onStatus?.(false);
  es.onmessage = (msg) => {
    try {
      onEvent(JSON.parse(msg.data) as ServerEvent);
    } catch {
      /* ignore malformed */
    }
  };
  return () => es.close();
}
