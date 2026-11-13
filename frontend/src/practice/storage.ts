/**
 * Per-browser persistence for practice mode (localStorage; every access is
 * guarded because storage can be unavailable or full).
 *
 * - Best score per song and mode (and per section).
 * - Latency calibration per microphone device.
 */
import type { PracticeMode } from './targets';
import type { PracticeResults } from './scoring/results';

const BEST_KEY = 'overtone.practice.best.v1';
const CAL_KEY = 'overtone.practice.calibration.v1';

/** A take counts for the song's best score when it judged at least this share of the targets. */
export const BEST_MIN_COVERAGE = 0.5;
/** …and at least this many targets. */
export const BEST_MIN_JUDGED = 8;

export interface BestRecord {
  accuracy: number;
  judged: number;
  total: number;
  at: string;
  settings: string;
}

export interface BestEntry {
  overall: BestRecord | null;
  /** By section index. */
  sections: Record<string, BestRecord>;
}

type BestStore = Record<string, Partial<Record<PracticeMode, BestEntry>>>;

export interface CalibrationRecord {
  roundTripMs: number;
  spreadMs: number;
  /** engine.getOutputLatency() at measurement time (ms), to notice device changes. */
  engineOutputMs: number;
  sampleRate: number;
  measuredAt: string;
  label: string | null;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable or full: best scores are a convenience */
  }
}

export function getBest(songId: string, mode: PracticeMode): BestEntry {
  const store = readJson<BestStore>(BEST_KEY, {});
  const e = store[songId]?.[mode];
  return { overall: e?.overall ?? null, sections: e?.sections ?? {} };
}

export interface BestUpdate {
  entry: BestEntry;
  /** True when the overall best improved with this take. */
  newOverall: boolean;
  previous: BestRecord | null;
  /** Section indices whose best improved. */
  newSections: number[];
}

/** Fold a finished take into the stored bests. */
export function recordBest(results: PracticeResults): BestUpdate {
  const store = readJson<BestStore>(BEST_KEY, {});
  const song = (store[results.songId] ??= {});
  const entry: BestEntry = song[results.mode] ?? { overall: null, sections: {} };
  const previous = entry.overall;
  let newOverall = false;
  const at = results.finishedAt;
  if (
    results.accuracy !== null &&
    results.judged >= BEST_MIN_JUDGED &&
    results.coverage >= BEST_MIN_COVERAGE &&
    (!previous || results.accuracy > previous.accuracy)
  ) {
    entry.overall = {
      accuracy: results.accuracy,
      judged: results.judged,
      total: results.total,
      at,
      settings: results.settingsLabel,
    };
    newOverall = true;
  }
  const newSections: number[] = [];
  for (const s of results.sections) {
    if (s.accuracy === null || s.total === 0 || s.judged < Math.max(1, Math.ceil(s.total * BEST_MIN_COVERAGE))) continue;
    const prev = entry.sections[String(s.index)];
    if (!prev || s.accuracy > prev.accuracy) {
      entry.sections[String(s.index)] = { accuracy: s.accuracy, judged: s.judged, total: s.total, at, settings: results.settingsLabel };
      newSections.push(s.index);
    }
  }
  song[results.mode] = entry;
  writeJson(BEST_KEY, store);
  return { entry, newOverall, previous, newSections };
}

export function clearBest(songId: string, mode: PracticeMode): void {
  const store = readJson<BestStore>(BEST_KEY, {});
  if (store[songId]) {
    delete store[songId][mode];
    writeJson(BEST_KEY, store);
  }
}

/** Calibrations are stored per input device ('default' when unknown). */
export function getCalibration(deviceKey: string | null): CalibrationRecord | null {
  const store = readJson<Record<string, CalibrationRecord>>(CAL_KEY, {});
  const rec = store[deviceKey || 'default'];
  return rec && Number.isFinite(rec.roundTripMs) ? rec : null;
}

export function setCalibration(deviceKey: string | null, rec: CalibrationRecord | null): void {
  const store = readJson<Record<string, CalibrationRecord>>(CAL_KEY, {});
  if (rec) store[deviceKey || 'default'] = rec;
  else delete store[deviceKey || 'default'];
  writeJson(CAL_KEY, store);
}
