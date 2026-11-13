import { describe, expect, it } from 'vitest';
import { makeScore } from '../../shell/testing/fixtures';
import { musicalClock } from '../../shell/timefmt';
import { currentMarkerIndex, markerRows } from './markerRows';

const score = makeScore({ songId: 's', bpm: 120, offset_s: 0 });
score.chords[5] = { ...score.chords[5], symbol: 'N.C.' };
const clock = musicalClock(score);

describe('markerRows', () => {
  it('merges sections and chords by time, sections first, without N.C.', () => {
    const rows = markerRows(score, clock, 'all');
    expect(rows[0]).toMatchObject({ kind: 'section', label: 'Intro', bar: 1, start: 0 });
    expect(rows[1]).toMatchObject({ kind: 'chord', label: 'C', bar: 1 });
    expect(rows.filter((r) => r.kind === 'section')).toHaveLength(score.sections.length);
    expect(rows.some((r) => r.label === 'N.C.')).toBe(false);
    for (let i = 1; i < rows.length; i++) expect(rows[i].start).toBeGreaterThanOrEqual(rows[i - 1].start);
  });

  it('filters by kind and numbers bars from the score', () => {
    expect(markerRows(score, clock, 'sections').every((r) => r.kind === 'section')).toBe(true);
    const chords = markerRows(score, clock, 'chords');
    expect(chords).toHaveLength(score.chords.length); // the chords view keeps N.C.
    expect(chords[4].bar).toBe(5);
  });

  it('finds the section and chord under the playhead', () => {
    const rows = markerRows(score, clock, 'all');
    const verse = score.sections[1];
    const t = verse.start_s + 0.1;
    expect(rows[currentMarkerIndex(rows, 'section', t)].label).toBe('Verse 1');
    expect(rows[currentMarkerIndex(rows, 'chord', t)].start).toBeCloseTo(verse.start_s);
    expect(currentMarkerIndex(rows, 'section', -1)).toBe(-1);
    expect(currentMarkerIndex(rows, 'section', score.sections.at(-1)!.end_s + 5)).toBe(-1);
  });
});
