/** Marker list model for the Markers panel (sections + chords). */
import type { Score } from '../../score/types';
import { barNumber, type MusicalClock } from '../../shell/timefmt';

export type MarkerFilter = 'all' | 'sections' | 'chords';

export interface MarkerRow {
  key: string;
  kind: 'section' | 'chord';
  label: string;
  start: number;
  end: number;
  /** Display bar number (a pickup bar is "0"). */
  bar: number;
  confidence?: number;
}

export function markerRows(score: Score, clock: MusicalClock | null, filter: MarkerFilter): MarkerRow[] {
  const rows: MarkerRow[] = [];
  if (filter !== 'chords') {
    score.sections.forEach((s, i) =>
      rows.push({
        key: `s${i}`,
        kind: 'section',
        label: s.label,
        start: s.start_s,
        end: s.end_s,
        bar: clock ? barNumber(clock, s.start_bar) : s.start_bar + 1,
      }),
    );
  }
  if (filter !== 'sections') {
    score.chords.forEach((c, i) => {
      if (c.symbol === 'N.C.' && filter === 'all') return; // keep the combined list readable
      rows.push({
        key: `c${i}`,
        kind: 'chord',
        label: c.symbol,
        start: c.start_s,
        end: c.end_s,
        bar: clock ? barNumber(clock, clock.map.barAtTick(c.tick)) : 0,
        confidence: c.confidence,
      });
    });
  }
  // Sections sort before chords that start at the same time.
  return rows.sort((a, b) => a.start - b.start || (a.kind === b.kind ? 0 : a.kind === 'section' ? -1 : 1));
}

/** Index of the row of `kind` that contains time t (start ≤ t < end), or -1. */
export function currentMarkerIndex(rows: MarkerRow[], kind: MarkerRow['kind'], t: number): number {
  // Binary search for the last row starting at or before t, then walk back to the kind.
  let lo = 0;
  let hi = rows.length - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].start <= t) {
      last = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  for (let i = last; i >= 0; i--) {
    const r = rows[i];
    if (r.kind !== kind) continue;
    return t < r.end ? i : -1;
  }
  return -1;
}
