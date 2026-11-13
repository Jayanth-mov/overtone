import { describe, expect, it } from 'vitest';
import type { Score } from '../score/types';
import {
  fitLabel,
  LANE_HEIGHT,
  layoutBoxes,
  layoutHeader,
  layoutWords,
  regionAt,
  RULER_HEIGHT,
  sectionColorKey,
  spanForDoubleClick,
} from './lanes';
import { barSpanAt, buildBeatGrid, editorScoreData, spanAt, spansInView, type WordSpan } from './scoreData';

const ALL = { sections: true, chords: true, beats: true, lyrics: true };
/** 6 px per character: easy arithmetic for label fitting. */
const measure = (s: string) => s.length * 6;

describe('layoutHeader', () => {
  it('stacks the ruler then sections, chords and lyrics', () => {
    const l = layoutHeader(ALL, { sections: true, chords: true, lyrics: true });
    expect(l.rulerHeight).toBe(RULER_HEIGHT);
    expect(l.lanes.map((x) => x.id)).toEqual(['sections', 'chords', 'lyrics']);
    expect(l.lanes[0].top).toBe(RULER_HEIGHT);
    expect(l.lanes[1].top).toBe(RULER_HEIGHT + LANE_HEIGHT.sections);
    expect(l.lanes[2].top).toBe(RULER_HEIGHT + LANE_HEIGHT.sections + LANE_HEIGHT.chords);
    expect(l.height).toBe(RULER_HEIGHT + LANE_HEIGHT.sections + LANE_HEIGHT.chords + LANE_HEIGHT.lyrics);
  });

  it('drops lanes that are toggled off or have no data', () => {
    const off = layoutHeader({ ...ALL, chords: false }, { sections: true, chords: true, lyrics: true });
    expect(off.lanes.map((x) => x.id)).toEqual(['sections', 'lyrics']);
    expect(off.lanes[1].top).toBe(RULER_HEIGHT + LANE_HEIGHT.sections);
    const instrumental = layoutHeader(ALL, { sections: true, chords: true, lyrics: false });
    expect(instrumental.lanes.map((x) => x.id)).toEqual(['sections', 'chords']);
    const noScore = layoutHeader(ALL, {});
    expect(noScore.lanes).toEqual([]);
    expect(noScore.height).toBe(RULER_HEIGHT);
  });

  it('hit-tests rows', () => {
    const l = layoutHeader(ALL, { sections: true, chords: true, lyrics: true });
    expect(regionAt(l, 0)).toBe('ruler');
    expect(regionAt(l, RULER_HEIGHT - 1)).toBe('ruler');
    expect(regionAt(l, RULER_HEIGHT)).toBe('sections');
    expect(regionAt(l, RULER_HEIGHT + LANE_HEIGHT.sections + 5)).toBe('chords');
    expect(regionAt(l, l.height - 1)).toBe('lyrics');
    expect(regionAt(l, l.height)).toBe('body');
    expect(regionAt(l, 500)).toBe('body');
  });
});

describe('fitLabel', () => {
  it('uses the label, then alternatives, then an ellipsis, then nothing', () => {
    expect(fitLabel('Am7', 30, measure)).toBe('Am7');
    expect(fitLabel('Cmaj7/G', 30, measure, ['C/G', 'C'])).toBe('C/G');
    expect(fitLabel('Chorus', 24, measure)).toBe('Cho…'); // 4 chars × 6 px
    expect(fitLabel('Chorus', 12, measure)).toBeNull();
    expect(fitLabel('', 100, measure)).toBeNull();
    expect(fitLabel('X', 0, measure)).toBeNull();
  });
});

describe('layoutBoxes', () => {
  const chords = [
    { start: 0, end: 2, label: 'C', simple: 'C', confidence: 0.9, none: false },
    { start: 2, end: 4, label: 'Gsus4/B', simple: 'G', confidence: 0.4, none: false },
    { start: 4, end: 4.1, label: 'Am', simple: 'Am', confidence: 0.9, none: false },
    { start: 4.1, end: 10, label: 'F', simple: 'F', confidence: 0.9, none: false },
  ];

  it('clips boxes to the view and keeps labels visible at the left edge (sticky)', () => {
    const view = { start: 1, end: 6 };
    const toX = (t: number) => ((t - view.start) / 5) * 100; // 20 px per second
    const boxes = layoutBoxes(chords, view, 100, toX, measure, 4);
    expect(boxes.map((b) => b.index)).toEqual([0, 1, 2, 3]);
    expect(boxes[0].x0).toBe(0); // starts before the view
    expect(boxes[0].textX).toBe(4);
    expect(boxes[0].text).toBe('C');
    // 40 px box: "Gsus4/B" (42 px) does not fit, its simple form does.
    expect(boxes[1].text).toBe('G');
    // 2 px box: no room for text.
    expect(boxes[2].text).toBeNull();
    expect(boxes[3].x1).toBe(100);
  });

  it('only includes spans that intersect the view', () => {
    const view = { start: 4.5, end: 5 };
    const boxes = layoutBoxes(chords, view, 100, (t) => (t - 4.5) * 200, measure);
    expect(boxes.map((b) => b.index)).toEqual([3]);
  });
});

describe('layoutWords', () => {
  const words: WordSpan[] = ['when', 'the', 'night', 'comes', 'falling'].map((text, i) => ({
    text,
    start: i * 0.5,
    end: i * 0.5 + 0.4,
    confidence: 0.9,
    line: 0,
  }));

  it('places words at their onsets and skips ones that would collide', () => {
    // 60 px per second: words are 30 px apart; "when" is 24 px wide + 6 px gap fits exactly.
    const placed = layoutWords(words, { start: 0, end: 5 }, 300, (t) => t * 60, measure, 6);
    expect(placed.map((p) => p.text)).toEqual(['when', 'the', 'night', 'falling']);
    // "comes" at x=90 collides with "night" (60..90 + gap), so it waits for a deeper zoom.
    expect(placed.find((p) => p.text === 'falling')!.x).toBe(120);
  });

  it('shows everything when zoomed in, and sticks a sounding word to the left edge', () => {
    const placed = layoutWords(words, { start: 0.2, end: 3 }, 1000, (t) => (t - 0.2) * 400, measure);
    expect(placed.map((p) => p.text)).toEqual(['when', 'the', 'night', 'comes', 'falling']);
    expect(placed[0].x).toBe(0);
  });
});

describe('double-click targets', () => {
  const data = {
    sections: [
      { start: 0, end: 10, label: 'Intro' },
      { start: 10, end: 30, label: 'Verse 1' },
    ],
    chords: [
      { start: 0, end: 5, label: 'C', simple: 'C', confidence: 1, none: false },
      { start: 5, end: 10, label: 'G', simple: 'G', confidence: 1, none: false },
    ],
    words: [{ start: 12, end: 12.4, text: 'hello', confidence: 1, line: 0 }],
    lines: [{ start: 12, end: 15 }],
    barAt: (t: number) => ({ start: Math.floor(t / 2) * 2, end: Math.floor(t / 2) * 2 + 2 }),
  };

  it('selects the item of the lane under the cursor', () => {
    expect(spanForDoubleClick('chords', 6, data)).toEqual({ start: 5, end: 10 });
    expect(spanForDoubleClick('sections', 6, data)).toEqual({ start: 0, end: 10 });
    expect(spanForDoubleClick('lyrics', 12.2, data)).toEqual({ start: 12, end: 12.4 });
    expect(spanForDoubleClick('lyrics', 13, data)).toEqual({ start: 12, end: 15 });
    expect(spanForDoubleClick('ruler', 6, data)).toBeNull();
  });

  it('in the waveform: section, else chord, else bar', () => {
    expect(spanForDoubleClick('body', 20, data)).toEqual({ start: 10, end: 30 });
    expect(spanForDoubleClick('body', 40, { ...data, sections: [] })).toEqual({ start: 40, end: 42 });
    expect(spanForDoubleClick('body', 7, { ...data, sections: [] })).toEqual({ start: 5, end: 10 });
  });
});

describe('section colours', () => {
  it('gives repeated section types the same colour family', () => {
    expect(sectionColorKey('Chorus')).toBe(sectionColorKey('Chorus 2'));
    expect(sectionColorKey('Verse 1')).toBe('piano');
    expect(sectionColorKey('Pre-Chorus')).toBe('bass');
    expect(sectionColorKey('Bridge')).toBe('drums');
    expect(sectionColorKey('Intro')).toBe(sectionColorKey('Outro'));
    expect(sectionColorKey('A')).toBe(sectionColorKey('A'));
  });
});

describe('editorScoreData', () => {
  const score = {
    bars: [
      { index: 0, tick: 0, ticks: 960, start_s: 0, end_s: 1, beats_s: [0, 0.5], pickup: true },
      { index: 1, tick: 960, ticks: 1920, start_s: 1, end_s: 3, beats_s: [1, 1.5, 2, 2.5], pickup: false },
      { index: 2, tick: 2880, ticks: 1920, start_s: 3, end_s: 5, beats_s: [3, 3.5, 4, 4.5], pickup: false },
    ],
    ppq: 480,
    time_signature: { numerator: 4, denominator: 4 },
    sections: [
      { label: 'B', start_bar: 2, end_bar: 3, start_s: 3, end_s: 5 },
      { label: 'A', start_bar: 0, end_bar: 2, start_s: 0, end_s: 3 },
    ],
    chords: [
      { tick: 0, dur: 960, start_s: 0, end_s: 1, symbol: 'N.C.', root: null, quality: '', bass: null, simple: 'N.C.', confidence: 1 },
      { tick: 960, dur: 1920, start_s: 1, end_s: 3, symbol: 'Am7', root: 'A', quality: 'min7', bass: null, simple: 'Am', confidence: 0.8 },
    ],
    lyrics: [
      {
        start_s: 1,
        end_s: 2,
        text: 'la la',
        words: [
          { text: 'la', start_s: 1, end_s: 1.4, tick: 960, confidence: 0.9 },
          { text: ' ', start_s: 1.4, end_s: 1.5, tick: 1100, confidence: 0.9 },
          { text: 'la', start_s: 1.5, end_s: 2, tick: 1200, confidence: 0.3 },
        ],
      },
    ],
  } as unknown as Score;

  it('derives sorted spans, a beat grid with downbeats, and is cached per score', () => {
    const d = editorScoreData(score)!;
    expect(d.sections.map((s) => s.label)).toEqual(['A', 'B']);
    expect(d.chords[0].none).toBe(true);
    expect(d.chords[1].simple).toBe('Am');
    expect(d.words.map((w) => w.text)).toEqual(['la', 'la']); // blank words dropped
    expect(Array.from(d.grid.times)).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5]);
    // The pickup bar's first beat is not a downbeat.
    expect(Array.from(d.grid.downbeat)).toEqual([0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    expect(Array.from(d.grid.bar)).toEqual([0, 0, 1, 1, 1, 1, 2, 2, 2, 2]);
    expect(d.clock).not.toBeNull();
    expect(d.clock!.hasPickup).toBe(true);
    expect(editorScoreData(score)).toBe(d);
    expect(editorScoreData(null)).toBeNull();
  });

  it('finds spans by time', () => {
    const d = editorScoreData(score)!;
    expect(spanAt(d.sections, 3)).toBe(1);
    expect(spanAt(d.sections, 2.999)).toBe(0);
    expect(spanAt(d.sections, 9)).toBe(-1);
    expect(spansInView(d.chords, 0.5, 1.2)).toEqual([0, 2]);
    expect(barSpanAt(d.bars, 4.2)).toEqual({ start: 3, end: 5 });
    expect(barSpanAt(d.bars, 7)).toBeNull();
  });

  it('keeps the beat grid strictly increasing even with glitches', () => {
    const grid = buildBeatGrid([
      { index: 0, tick: 0, ticks: 1920, start_s: 0, end_s: 2, beats_s: [0, 0.5, 0.5, Number.NaN], pickup: false },
    ]);
    expect(Array.from(grid.times)).toEqual([0, 0.5]);
  });
});
