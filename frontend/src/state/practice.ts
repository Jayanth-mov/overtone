/**
 * Practice-mode state: the player's settings (persisted per browser) and the
 * runtime status the Practice panel renders (written by src/practice/session.ts).
 *
 * The practice *mode* is not stored here: it follows the Interpretation
 * panel's instrument (voice → Sing, piano → Piano, guitar → Guitar), so the
 * Sheet always shows exactly what is being scored.
 *
 * High-rate data (pitch frames, chroma, key presses) lives in the session
 * object and is drawn straight to canvases; only low-rate summaries go
 * through this store.
 * Owner: practice module.
 */
import { create } from 'zustand';
import type { MicDevice, MicStatus } from '../practice/audio/mic';
import type { MidiDevice, MidiSupport } from '../practice/midi';
import type { HandFilter } from '../practice/scoring/piano';
import type { PracticeResults } from '../practice/scoring/results';
import type { Tolerance } from '../practice/scoring/sing';
import type { BestEntry, CalibrationRecord } from '../practice/storage';
import type { PracticeMode } from '../practice/targets';

export interface PracticeSettings {
  /** Selected microphone (null = system default). */
  micDeviceId: string | null;
  /** 'all' or a Web MIDI input id. */
  midiInputId: string;
  tolerance: Tolerance;
  hand: HandFilter;
  /** Piano: hold the song at each target until the right keys are pressed. */
  waitMode: boolean;
  /** Linear gain (0..1) of the player's own stem while practicing, per mode. */
  partLevel: Record<PracticeMode, number>;
  /** Manual offsets (ms) on top of calibration; positive = "I'm judged late". */
  micTrimMs: number;
  midiTrimMs: number;
  /** The player confirmed they use headphones (hides the reminder). */
  headphonesAck: boolean;
  /** Lane zoom, px per song second. */
  pxPerSec: Record<PracticeMode, number>;
  resultsOpen: boolean;
}

export type PracticePhase = 'idle' | 'running' | 'waiting';

export interface LiveStats {
  judged: number;
  hits: number;
  accuracy: number | null;
  streak: number;
  bestStreak: number;
  /** Mode-specific detail, e.g. "P 12 · G 3 · ✕ 2". */
  detail: string;
}

export interface MicRuntime {
  status: MicStatus;
  error: string | null;
  devices: MicDevice[];
  label: string | null;
  sampleRate: number | null;
  permission: 'granted' | 'denied' | 'prompt' | 'unknown';
  /** Capture is running on the ScriptProcessor fallback. */
  degraded: boolean;
  /** The AudioContext is suspended (needs a click to start). */
  suspended: boolean;
}

export interface MidiRuntime {
  support: MidiSupport;
  error: string | null;
  devices: MidiDevice[];
  lastNote: string | null;
}

export interface CalibrationRuntime {
  status: 'idle' | 'running' | 'failed';
  progress: number;
  message: string | null;
  /** Calibration of the current microphone, if any. */
  record: CalibrationRecord | null;
}

export interface PracticeRuntime {
  phase: PracticePhase;
  mic: MicRuntime;
  midi: MidiRuntime;
  output: { label: string | null; headphones: boolean | null };
  calibration: CalibrationRuntime;
  live: LiveStats;
  /** Piano wait mode: MIDI notes the song is waiting for. */
  waitingFor: number[] | null;
  /** Last finished take. */
  results: PracticeResults | null;
  /** Stored bests for the current song and mode. */
  best: BestEntry | null;
  newBest: boolean;
  /** Short status note for the player (e.g. why the vocals stay audible). */
  notice: string | null;
}

export interface PracticeState extends PracticeSettings, PracticeRuntime {
  setSettings(patch: Partial<PracticeSettings>): void;
}

const STORAGE_KEY = 'overtone.practice.v1';

export const DEFAULT_SETTINGS: PracticeSettings = {
  micDeviceId: null,
  midiInputId: 'all',
  tolerance: 'normal',
  hand: 'both',
  waitMode: false,
  partLevel: { sing: 0.15, piano: 0.3, guitar: 0.3 },
  micTrimMs: 0,
  midiTrimMs: 0,
  headphonesAck: false,
  pxPerSec: { sing: 110, piano: 160, guitar: 70 },
  resultsOpen: false,
};

export const EMPTY_LIVE: LiveStats = { judged: 0, hits: 0, accuracy: null, streak: 0, bestStreak: 0, detail: '' };

/** Lane zoom limits (px per song second) per mode. */
export const PX_PER_SEC_LIMITS: Record<PracticeMode, [number, number]> = { sing: [40, 400], piano: [60, 600], guitar: [25, 250] };
/** Manual timing trims are kept within ±this many ms. */
export const TRIM_LIMIT_MS = 200;

const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof PracticeSettings)[];
const MODES: PracticeMode[] = ['sing', 'piano', 'guitar'];
const TOLERANCES: Tolerance[] = ['easy', 'normal', 'strict'];
const HANDS: HandFilter[] = ['right', 'left', 'both'];

function num(v: unknown, lo: number, hi: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
}

/**
 * Settings merged over `base`, keeping only well-formed values (storage can
 * hold anything an older build or a hand edit left there; a tolerance the
 * scorer does not know would silently judge nothing).
 */
export function sanitizeSettings(raw: unknown, base: PracticeSettings = DEFAULT_SETTINGS): PracticeSettings {
  const out: PracticeSettings = { ...base, partLevel: { ...base.partLevel }, pxPerSec: { ...base.pxPerSec } };
  if (!raw || typeof raw !== 'object') return out;
  const v = raw as Record<string, unknown>;
  if (v.micDeviceId === null || (typeof v.micDeviceId === 'string' && v.micDeviceId)) out.micDeviceId = v.micDeviceId as string | null;
  if (typeof v.midiInputId === 'string' && v.midiInputId) out.midiInputId = v.midiInputId;
  if (TOLERANCES.includes(v.tolerance as Tolerance)) out.tolerance = v.tolerance as Tolerance;
  if (HANDS.includes(v.hand as HandFilter)) out.hand = v.hand as HandFilter;
  for (const k of ['waitMode', 'headphonesAck', 'resultsOpen'] as const) if (typeof v[k] === 'boolean') out[k] = v[k] as boolean;
  out.micTrimMs = Math.round(num(v.micTrimMs, -TRIM_LIMIT_MS, TRIM_LIMIT_MS, out.micTrimMs));
  out.midiTrimMs = Math.round(num(v.midiTrimMs, -TRIM_LIMIT_MS, TRIM_LIMIT_MS, out.midiTrimMs));
  const level = v.partLevel && typeof v.partLevel === 'object' ? (v.partLevel as Record<string, unknown>) : {};
  const zoom = v.pxPerSec && typeof v.pxPerSec === 'object' ? (v.pxPerSec as Record<string, unknown>) : {};
  for (const m of MODES) {
    out.partLevel[m] = num(level[m], 0, 1, out.partLevel[m]);
    const [lo, hi] = PX_PER_SEC_LIMITS[m];
    out.pxPerSec[m] = num(zoom[m], lo, hi, out.pxPerSec[m]);
  }
  return out;
}

function loadSettings(): PracticeSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? sanitizeSettings(JSON.parse(raw)) : sanitizeSettings(null);
  } catch {
    return sanitizeSettings(null);
  }
}

function saveSettings(s: PracticeSettings): void {
  try {
    const out: Partial<PracticeSettings> = {};
    for (const k of SETTING_KEYS) (out as Record<string, unknown>)[k] = s[k];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
  } catch {
    /* storage unavailable */
  }
}

export const usePractice = create<PracticeState>((set) => ({
  ...loadSettings(),
  phase: 'idle',
  mic: {
    status: 'closed',
    error: null,
    devices: [],
    label: null,
    sampleRate: null,
    permission: 'unknown',
    degraded: false,
    suspended: false,
  },
  midi: { support: 'unknown', error: null, devices: [], lastNote: null },
  output: { label: null, headphones: null },
  calibration: { status: 'idle', progress: 0, message: null, record: null },
  live: EMPTY_LIVE,
  waitingFor: null,
  results: null,
  best: null,
  newBest: false,
  notice: null,

  setSettings(patch) {
    const next = sanitizeSettings({ ...practiceSettings(), ...patch }, practiceSettings());
    set(next);
    saveSettings(next);
  },
}));

/** Current settings as a plain object. */
export function practiceSettings(): PracticeSettings {
  const s = usePractice.getState();
  const out = {} as PracticeSettings;
  for (const k of SETTING_KEYS) (out as unknown as Record<string, unknown>)[k] = s[k];
  return out;
}
