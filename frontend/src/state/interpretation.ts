/**
 * How the user wants to play the song: instrument, difficulty, key, capo, vocal range,
 * plus the Sheet / Chords & Lyrics view preferences.
 * Owner: sheet/interpretation module. Practice mode and the chord chart read it.
 * Persisted to localStorage (per-viewer convenience only).
 *
 * Playback link: while `linkAudio` is on, the engine's transpose follows
 * `transpose` (and a transpose made in the playback controls is adopted here),
 * so the notation and what you hear stay in the same key.
 */
import { create } from 'zustand';
import { engine } from '../audio/engine';

export type Instrument = 'voice' | 'piano' | 'guitar' | 'bass';
export type Level = 'easy' | 'medium' | 'full';
export type NotationStyle = 'standard' | 'tab' | 'both';
export type SheetLayout = 'page' | 'horizontal';

export interface VocalRange {
  /** Lowest comfortable MIDI note. */
  low: number;
  /** Highest comfortable MIDI note. */
  high: number;
  label: string;
}

export const VOCAL_RANGES: VocalRange[] = [
  { label: 'Soprano', low: 60, high: 81 },
  { label: 'Mezzo', low: 57, high: 77 },
  { label: 'Alto', low: 53, high: 74 },
  { label: 'Tenor', low: 48, high: 69 },
  { label: 'Baritone', low: 45, high: 65 },
  { label: 'Bass', low: 40, high: 62 },
];

export const INSTRUMENTS: Instrument[] = ['voice', 'piano', 'guitar', 'bass'];
export const LEVELS: Level[] = ['easy', 'medium', 'full'];
/** Transpose range of the notation (and of the engine). */
export const TRANSPOSE_LIMIT = 12;
export const MAX_CAPO = 7;
export const SHEET_ZOOM_LIMITS = { min: 0.5, max: 2, step: 0.1 } as const;
export const CHART_FONT_LIMITS = { min: 11, max: 28, step: 1 } as const;

export interface InterpretationState {
  instrument: Instrument;
  level: Level;
  /** Semitones applied to notation (and to audio when linkAudio is on). */
  transpose: number;
  /** When true, transposing the notation also transposes playback. */
  linkAudio: boolean;
  /** Guitar capo fret, or 'auto' to pick the easiest. */
  capo: number | 'auto';
  /** null = keep the song's own key. */
  vocalRange: VocalRange | null;
  notation: NotationStyle;
  showLyrics: boolean;
  showChords: boolean;
  /** Use simplified (triad) chord symbols. */
  simpleChords: boolean;

  // ---- view preferences (Sheet, Chords & Lyrics) ----
  /** alphaTab scale, 0.5..2. */
  sheetZoom: number;
  sheetLayout: SheetLayout;
  /** Keep the sheet cursor / current chart line in view during playback. */
  follow: boolean;
  /** Chord chart text size in px. */
  chartFontSize: number;

  set(patch: Partial<Omit<InterpretationState, 'set' | 'reset'>>): void;
  /** Back to the song's own key and the default arrangement (view preferences are kept). */
  reset(): void;
}

const STORAGE_KEY = 'overtone.interpretation.v1';

type Data = Omit<InterpretationState, 'set' | 'reset'>;

const defaults: Data = {
  instrument: 'voice',
  level: 'medium',
  transpose: 0,
  linkAudio: true,
  capo: 'auto',
  vocalRange: null,
  notation: 'both',
  showLyrics: true,
  showChords: true,
  simpleChords: false,
  sheetZoom: 1,
  sheetLayout: 'page',
  follow: true,
  chartFontSize: 15,
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Keep only well-formed values (storage can hold anything from older builds). */
export function sanitize(patch: Partial<Data>): Partial<Data> {
  const out: Partial<Data> = {};
  if (patch.instrument !== undefined && INSTRUMENTS.includes(patch.instrument)) out.instrument = patch.instrument;
  if (patch.level !== undefined && LEVELS.includes(patch.level)) out.level = patch.level;
  if (typeof patch.transpose === 'number' && Number.isFinite(patch.transpose)) {
    out.transpose = clamp(Math.round(patch.transpose), -TRANSPOSE_LIMIT, TRANSPOSE_LIMIT);
  }
  if (typeof patch.linkAudio === 'boolean') out.linkAudio = patch.linkAudio;
  if (patch.capo === 'auto') out.capo = 'auto';
  else if (typeof patch.capo === 'number' && Number.isFinite(patch.capo)) out.capo = clamp(Math.round(patch.capo), 0, MAX_CAPO);
  if (patch.vocalRange === null) out.vocalRange = null;
  else if (
    patch.vocalRange &&
    typeof patch.vocalRange.low === 'number' &&
    typeof patch.vocalRange.high === 'number' &&
    patch.vocalRange.high > patch.vocalRange.low
  ) {
    out.vocalRange = { low: patch.vocalRange.low, high: patch.vocalRange.high, label: String(patch.vocalRange.label ?? 'Custom') };
  }
  if (patch.notation !== undefined && ['standard', 'tab', 'both'].includes(patch.notation)) out.notation = patch.notation;
  for (const k of ['showLyrics', 'showChords', 'simpleChords', 'follow'] as const) {
    if (typeof patch[k] === 'boolean') out[k] = patch[k];
  }
  if (typeof patch.sheetZoom === 'number' && Number.isFinite(patch.sheetZoom)) {
    out.sheetZoom = Math.round(clamp(patch.sheetZoom, SHEET_ZOOM_LIMITS.min, SHEET_ZOOM_LIMITS.max) * 100) / 100;
  }
  if (patch.sheetLayout === 'page' || patch.sheetLayout === 'horizontal') out.sheetLayout = patch.sheetLayout;
  if (typeof patch.chartFontSize === 'number' && Number.isFinite(patch.chartFontSize)) {
    out.chartFontSize = clamp(Math.round(patch.chartFontSize), CHART_FONT_LIMITS.min, CHART_FONT_LIMITS.max);
  }
  return out;
}

function loadSaved(): Partial<Data> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? sanitize(JSON.parse(raw) as Partial<Data>) : {};
  } catch {
    return {};
  }
}

function persist(state: Data) {
  try {
    const data: Record<string, unknown> = {};
    for (const k of Object.keys(defaults) as (keyof Data)[]) data[k] = state[k];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    /* storage unavailable (private window, blocked site data) */
  }
}

export const useInterpretation = create<InterpretationState>((set, get) => ({
  ...defaults,
  ...loadSaved(),
  set(patch) {
    const clean = sanitize(patch);
    if (Object.keys(clean).length === 0) return;
    set(clean);
    persist(get());
  },
  reset() {
    set({
      instrument: get().instrument,
      level: defaults.level,
      transpose: 0,
      capo: 'auto',
      vocalRange: null,
      simpleChords: false,
    });
    persist(get());
  },
}));

// --------------------------------------------------------------------------- //
// Playback link
// --------------------------------------------------------------------------- //

let linkInstalled = false;
/** Last transpose we pushed into the engine (null = we do not own its transpose). */
let pushed: number | null = null;

function pushToEngine(semitones: number) {
  const v = clamp(Math.round(semitones), -TRANSPOSE_LIMIT, TRANSPOSE_LIMIT);
  pushed = v;
  if (engine.getState().transpose !== v) engine.setTranspose(v);
}

/**
 * Keep the engine's transpose and the notation's transpose in step while
 * `linkAudio` is on. Idempotent; installed when this module loads in a browser.
 */
export function installPlaybackLink(): () => void {
  if (linkInstalled) return () => {};
  linkInstalled = true;
  let lastSong = engine.getState().songId;
  let lastLoaded = engine.getState().loaded;

  const unsubState = useInterpretation.subscribe((s, prev) => {
    if (s.linkAudio && (s.transpose !== prev.transpose || !prev.linkAudio)) pushToEngine(s.transpose);
    if (!s.linkAudio && prev.linkAudio) {
      // Unlinking hands playback back to the song's own key, unless someone else changed it meanwhile.
      if (pushed !== null && engine.getState().transpose === pushed) engine.setTranspose(0);
      pushed = null;
    }
  });

  const unsubEngine = engine.subscribe((es) => {
    const s = useInterpretation.getState();
    const songChanged = es.songId !== lastSong || (es.loaded && !lastLoaded);
    lastSong = es.songId;
    lastLoaded = es.loaded;
    if (!s.linkAudio) return;
    if (songChanged) {
      // A newly loaded song starts untransposed in the engine: re-apply ours.
      pushToEngine(s.transpose);
      return;
    }
    // While a song is (un)loading the engine may report transient defaults; ignore them.
    if (es.loading || !es.songId) return;
    if (pushed !== null && es.transpose !== pushed) {
      // Transposed from the playback controls: the notation follows.
      pushed = es.transpose;
      s.set({ transpose: es.transpose });
    }
  });

  if (useInterpretation.getState().linkAudio) pushToEngine(useInterpretation.getState().transpose);
  return () => {
    unsubState();
    unsubEngine();
    linkInstalled = false;
  };
}

if (typeof window !== 'undefined') installPlaybackLink();
