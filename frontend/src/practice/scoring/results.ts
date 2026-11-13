/**
 * Take results: overall and per-section accuracy plus a timing histogram,
 * computed the same way for every mode from a flat list of judged items.
 */
import type { PracticeMode, SectionSpan } from '../targets';
import { median } from '../music';

export type ItemStatus = 'hit' | 'miss' | 'pending' | 'skipped' | 'unscored';

export interface JudgedItem {
  /** Song seconds. */
  start: number;
  status: ItemStatus;
  /** Real-time ms (positive = late), when the mode measures timing for this item. */
  timingMs: number | null;
}

export interface ErrorEvent {
  /** Song seconds of a wrong or extra note (piano). */
  song: number;
}

export interface SectionResult {
  index: number;
  label: string;
  start: number;
  end: number;
  /** Scorable targets in the section. */
  total: number;
  judged: number;
  hits: number;
  errors: number;
  accuracy: number | null;
}

export interface TimingStats {
  minMs: number;
  maxMs: number;
  binMs: number;
  /** Counts per bin from minMs; values outside are clamped into the end bins. */
  bins: number[];
  n: number;
  meanMs: number | null;
  medianMs: number | null;
  sdMs: number | null;
  early: number;
  late: number;
  /** Within ±onTimeMs. */
  onTime: number;
  onTimeMs: number;
}

export interface PracticeResults {
  mode: PracticeMode;
  songId: string;
  finishedAt: string;
  /** Real seconds the take lasted. */
  durationSec: number;
  /** Scorable targets in the whole arrangement. */
  total: number;
  judged: number;
  hits: number;
  errors: number;
  accuracy: number | null;
  /** judged / total. */
  coverage: number;
  /** Mode-specific counts for display (e.g. perfect, good, missed, wrong, extra). */
  counts: { label: string; value: number; tone: 'ok' | 'good' | 'bad' | 'neutral' }[];
  sections: SectionResult[];
  timing: TimingStats;
  /** Singing: mean absolute deviation of hit notes (cents). */
  meanAbsCents: number | null;
  /** Piano: suggested change to the MIDI trim (ms) when timing is consistently off. */
  suggestedTrimMs: number | null;
  /** Short human description of the settings used, e.g. "Normal tolerance · Medium". */
  settingsLabel: string;
}

export const HISTOGRAM: Record<PracticeMode, { minMs: number; maxMs: number; binMs: number; onTimeMs: number }> = {
  piano: { minMs: -150, maxMs: 150, binMs: 10, onTimeMs: 40 },
  sing: { minMs: -300, maxMs: 300, binMs: 25, onTimeMs: 75 },
  guitar: { minMs: -300, maxMs: 900, binMs: 50, onTimeMs: 150 },
};

export function timingStats(values: number[], cfg: { minMs: number; maxMs: number; binMs: number; onTimeMs: number }): TimingStats {
  const nb = Math.max(1, Math.round((cfg.maxMs - cfg.minMs) / cfg.binMs));
  const bins = new Array<number>(nb).fill(0);
  let early = 0;
  let late = 0;
  let onTime = 0;
  for (const v of values) {
    const i = Math.min(nb - 1, Math.max(0, Math.floor((v - cfg.minMs) / cfg.binMs)));
    bins[i]++;
    if (Math.abs(v) <= cfg.onTimeMs) onTime++;
    else if (v < 0) early++;
    else late++;
  }
  const n = values.length;
  const mean = n ? values.reduce((a, b) => a + b, 0) / n : null;
  const sd = n > 1 && mean !== null ? Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1)) : null;
  return {
    ...cfg,
    bins,
    n,
    meanMs: mean,
    medianMs: n ? median(values) : null,
    sdMs: sd,
    early,
    late,
    onTime,
  };
}

export interface ComputeInput {
  mode: PracticeMode;
  songId: string;
  items: JudgedItem[];
  errors?: ErrorEvent[];
  sections: SectionSpan[];
  startedAt: number;
  endedAt: number;
  counts: PracticeResults['counts'];
  meanAbsCents?: number | null;
  settingsLabel: string;
}

export function computeResults(input: ComputeInput): PracticeResults {
  const { items, sections } = input;
  const errors = input.errors ?? [];
  const scorable = items.filter((it) => it.status !== 'unscored');
  const judgedItems = items.filter((it) => it.status === 'hit' || it.status === 'miss');
  const hits = judgedItems.filter((it) => it.status === 'hit').length;
  const judged = judgedItems.length;
  const denom = judged + errors.length;

  const sectionResults: SectionResult[] = sections.map((s, idx) => {
    const isLast = idx === sections.length - 1;
    const inSec = (t: number) => (t >= s.start || idx === 0) && (t < s.end || isLast);
    const secItems = scorable.filter((it) => inSec(it.start));
    const secJudged = secItems.filter((it) => it.status === 'hit' || it.status === 'miss');
    const secHits = secJudged.filter((it) => it.status === 'hit').length;
    const secErrors = errors.filter((e) => inSec(e.song)).length;
    const d = secJudged.length + secErrors;
    return {
      index: s.index,
      label: s.label,
      start: s.start,
      end: s.end,
      total: secItems.length,
      judged: secJudged.length,
      hits: secHits,
      errors: secErrors,
      accuracy: d > 0 ? secHits / d : null,
    };
  });

  const timingValues = judgedItems
    .filter((it) => it.status === 'hit' && it.timingMs !== null && Number.isFinite(it.timingMs))
    .map((it) => it.timingMs as number);
  const timing = timingStats(timingValues, HISTOGRAM[input.mode]);

  let suggestedTrimMs: number | null = null;
  if (input.mode === 'piano' && timing.n >= 8 && timing.medianMs !== null && timing.sdMs !== null) {
    // A consistent offset with little spread points at latency, not at the player.
    if (Math.abs(timing.medianMs) >= 12 && timing.sdMs < 45) suggestedTrimMs = Math.round(timing.medianMs);
  }

  return {
    mode: input.mode,
    songId: input.songId,
    finishedAt: new Date(input.endedAt).toISOString(),
    durationSec: Math.max(0, (input.endedAt - input.startedAt) / 1000),
    total: scorable.length,
    judged,
    hits,
    errors: errors.length,
    accuracy: denom > 0 ? hits / denom : null,
    coverage: scorable.length ? judged / scorable.length : 0,
    counts: input.counts,
    sections: sectionResults,
    timing,
    meanAbsCents: input.meanAbsCents ?? null,
    suggestedTrimMs,
    settingsLabel: input.settingsLabel,
  };
}

export function formatPercent(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? '—' : `${Math.round(v * 100)}%`;
}
