import { describe, expect, it } from 'vitest';
import { arrange } from '../../score/interpret';
import { makeScore } from '../../score/interpret/fixtures';
import type { Score } from '../../score/types';
import { buildTimeMap } from '../../score/timemap';
import { buildChart, chartFollowTop, lineSection, rowAt, splitWord, toChordPro } from './chart';

const settings = (instrument: 'voice' | 'guitar' | 'piano' | 'bass', extra = {}) => ({
  instrument,
  level: 'medium' as const,
  transpose: 0,
  capo: 'auto' as const,
  vocalRange: null,
  simpleChords: false,
  ...extra,
});

describe('splitWord', () => {
  it('splits words into sung syllables, keeping case and punctuation', () => {
    expect(splitWord('Running,', ['run', 'ning'])).toEqual(['Run', 'ning,']);
    expect(splitWord('again', ['a', 'gain'])).toEqual(['a', 'gain']);
    expect(splitWord("don't", ['don', 't'])).toEqual(["don'", 't']);
  });
  it('refuses syllables that do not spell the word', () => {
    expect(splitWord('hello', ['hel', 'p'])).toBeNull();
    expect(splitWord('hello', ['hello'])).toBeNull();
  });
});

describe('buildChart', () => {
  const score: Score = makeScore({ title: 'Chart', bars: 16, intro: 2, seed: 4, progression: ['C', 'G', 'Am', 'F'] });

  it('keeps every lyric word and every chord exactly once', () => {
    const arr = arrange(score, settings('voice'));
    const chart = buildChart(score, arr);
    const words = score.lyrics.flatMap((l) => l.words.map((w) => w.text)).join(' ');
    const text = chart.rows
      .filter((r) => r.kind === 'lyrics')
      .flatMap((r) => (r.kind === 'lyrics' ? r.tokens : []))
      .filter((t) => !t.gap)
      .map((t) => t.text + (t.join ? '' : ' '))
      .join('')
      .trim()
      .replace(/\s+/g, ' ');
    expect(text).toBe(words);
    const placed = chart.rows.flatMap((r) => (r.kind === 'lyrics' ? r.tokens.flatMap((t) => t.chords) : r.cells.flatMap((c) => c.chords)));
    expect(placed.map((c) => c.tick).sort((a, b) => a - b)).toEqual(arr.chords.map((c) => c.tick));
  });

  it('puts chords above the syllable they change on', () => {
    const arr = arrange(score, settings('voice'));
    const chart = buildChart(score, arr);
    for (const r of chart.rows) {
      if (r.kind !== 'lyrics') continue;
      r.tokens.forEach((t, i) => {
        const inWord = t.join || (i > 0 && r.tokens[i - 1].join);
        for (const c of t.chords) {
          // Within a beat of the syllable, on its own gap token, or (inside a sung word) on its nearer syllable.
          if (t.gap) expect(c.tick).toBe(t.tick);
          else if (!inWord) expect(Math.abs(c.tick - t.tick)).toBeLessThan(480);
        }
        // Gaps never split a word.
        if (t.gap && i > 0) expect(r.tokens[i - 1].join).toBe(false);
      });
    }
  });

  it('turns bars without lyrics into chord-only rows', () => {
    const arr = arrange(score, settings('voice'));
    const chart = buildChart(score, arr);
    const intro = chart.rows[0];
    expect(intro.kind).toBe('bars');
    if (intro.kind === 'bars') {
      expect(intro.cells.map((c) => c.chords.map((x) => x.name).join(' '))).toEqual(['C', 'G']);
      expect(intro.cells[0].label).toBe('1');
    }
  });

  it('groups rows under their sections in time order', () => {
    const arr = arrange(score, settings('voice'));
    const chart = buildChart(score, arr);
    expect(chart.sections.map((s) => s.label)).toEqual(score.sections.map((s) => s.label));
    const starts = chart.rows.map((r) => r.start_s);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
  });

  it('puts a line opening with a pickup into the section holding most of its words', () => {
    const tm = buildTimeMap(score);
    const beat = tm.beatTicks;
    const word = (text: string, tick: number) => ({
      text,
      tick,
      start_s: tm.tickToSeconds(tick),
      end_s: tm.tickToSeconds(tick + beat / 2),
      confidence: 1,
    });
    const line = (words: ReturnType<typeof word>[]) => ({
      start_s: words[0].start_s,
      end_s: words[words.length - 1].end_s,
      text: words.map((w) => w.text).join(' '),
      words,
    });
    const verseEnd = score.bars[7].tick + score.bars[7].ticks;
    const twoSections: Score = {
      ...score,
      sections: [
        { label: 'Verse', start_bar: 0, end_bar: 8, start_s: score.bars[0].start_s, end_s: score.bars[7].end_s },
        { label: 'Chorus', start_bar: 8, end_bar: 16, start_s: score.bars[8].start_s, end_s: score.bars[15].end_s },
      ],
      lyrics: [
        line([word('Walking', score.bars[4].tick), word('down', score.bars[4].tick + beat), word('the', score.bars[5].tick), word('road', score.bars[5].tick + 2 * beat)]),
        // Sung two beats before the chorus: "There's | something in the air".
        line([
          word("There's", verseEnd - 2 * beat),
          word('something', score.bars[8].tick),
          word('in', score.bars[8].tick + 2 * beat),
          word('the', score.bars[9].tick),
          word('air', score.bars[9].tick + beat),
        ]),
        // A line across a bar line inside the chorus.
        line([word('one', score.bars[12].tick - 3 * beat), word('two', score.bars[12].tick - 2 * beat), word('three', score.bars[12].tick)]),
      ],
    };
    const chart = buildChart(twoSections, arrange(twoSections, settings('voice')));
    const lyricsOf = (label: string) =>
      chart.sections
        .filter((s) => s.label === label)
        .flatMap((s) => s.rows)
        .flatMap((r) => (r.kind === 'lyrics' ? [r.tokens.filter((t) => !t.gap).map((t) => t.text).join(' ')] : []));
    expect(chart.sections.map((s) => s.label)).toEqual(['Verse', 'Chorus']);
    expect(lyricsOf('Verse')).toEqual(['Walking down the road']);
    expect(lyricsOf('Chorus')[0]).toMatch(/^There's some/);
    expect(lyricsOf('Chorus')).toHaveLength(2);
    // Rows stay in time order, and the chorus heading starts with the pickup.
    const starts = chart.rows.map((r) => r.start_s);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    expect(chart.sections[1].start_s).toBeLessThan(score.bars[8].start_s);
    expect(lineSection(score.bars, twoSections.sections, [verseEnd - 2 * beat, score.bars[8].tick])).toBe(1); // a tie: the later one
    // Most words before the chorus: the line stays in the verse.
    expect(lineSection(score.bars, twoSections.sections, [score.bars[7].tick, verseEnd - beat, score.bars[8].tick])).toBe(0);
    // The ChordPro text follows the same sections.
    const cho = toChordPro(chart, { title: 'T' });
    expect(cho.indexOf("There's")).toBeGreaterThan(cho.indexOf('{start_of_chorus: Chorus}'));
  });

  it('keeps rows outside every section in time order, in nameless sections', () => {
    // Sections that start late and stop early (a partial or hand-edited score).
    const partial: Score = {
      ...score,
      sections: [
        { label: 'Verse', start_bar: 4, end_bar: 8, start_s: score.bars[4].start_s, end_s: score.bars[7].end_s },
        { label: 'Chorus', start_bar: 8, end_bar: 12, start_s: score.bars[8].start_s, end_s: score.bars[11].end_s },
      ],
    };
    const chart = buildChart(partial, arrange(partial, settings('voice')));
    expect(chart.sections.map((s) => s.label)).toEqual(['', 'Verse', 'Chorus', '']);
    const starts = chart.rows.map((r) => r.start_s);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    expect(chart.sections[0].rows.every((r) => r.bar < 4)).toBe(true);
    expect(chart.sections[3].rows.every((r) => r.bar >= 12)).toBe(true);
    // The current row is found everywhere, including the trailing rows.
    chart.rows.forEach((r, i) => expect(rowAt(chart.rows, r.start_s + 0.01)).toBe(i));
  });

  it('restates the chord still sounding at the start of a line that opens without a change', () => {
    // One chord for the whole song: no lyric line has a change of its own.
    const held: Score = { ...score, chords: [{ ...score.chords[0], tick: 0, start_s: 0 }] };
    const chart = buildChart(held, arrange(held, settings('voice')));
    const lines = chart.rows.filter((r) => r.kind === 'lyrics');
    expect(lines.length).toBeGreaterThan(1);
    for (const r of lines) expect(r.kind === 'lyrics' && r.carry?.tick).toBe(0);

    // With a chord change on every bar, a line that opens on a change carries nothing,
    // and a carried chord is always the last change before the line.
    const arr = arrange(score, settings('voice'));
    const busy = buildChart(score, arr);
    for (const r of busy.rows) {
      if (r.kind !== 'lyrics') continue;
      const first = r.tokens.findIndex((t) => !t.gap);
      const opens = r.tokens.slice(0, first + 1).some((t) => t.chords.length > 0);
      if (opens) expect(r.carry).toBeNull();
      else if (r.carry) expect(r.carry.tick).toBe(Math.max(...arr.chords.filter((c) => c.tick < r.startTick).map((c) => c.tick)));
    }

    // N.C. is never restated.
    const stopped: Score = { ...held, chords: [{ ...held.chords[0], quality: 'N', root: null, bass: null, symbol: 'N.C.' } as Score['chords'][number]] };
    const quiet = buildChart(stopped, arrange(stopped, settings('voice')));
    for (const r of quiet.rows) if (r.kind === 'lyrics') expect(r.carry).toBeNull();
  });

  it('shows capo shapes on guitar and sounding chords elsewhere', () => {
    const flat = makeScore({ tonic: 'Bb', progression: ['Bb', 'Eb', 'F', 'Gm'], seed: 2 });
    const guitar = buildChart(flat, arrange(flat, settings('guitar', { level: 'easy' })));
    expect(guitar.chords.map((c) => c.name)).toEqual(['G', 'C', 'D', 'Em']);
    expect(guitar.chords.every((c) => c.diagram)).toBe(true);
    const piano = buildChart(flat, arrange(flat, settings('piano')));
    expect(piano.chords.map((c) => c.name)).toEqual(['Bb', 'Eb', 'F', 'Gm']);
  });

  it('follows transposition', () => {
    const chart = buildChart(score, arrange(score, settings('voice', { transpose: 2 })));
    expect(chart.chords.map((c) => c.name)).toEqual(['D', 'A', 'Bm', 'G']);
  });

  it('finds the current row by time', () => {
    const chart = buildChart(score, arrange(score, settings('voice')));
    expect(rowAt(chart.rows, -1)).toBe(-1);
    expect(rowAt(chart.rows, chart.rows[0].start_s)).toBe(0);
    const mid = chart.rows[3];
    expect(rowAt(chart.rows, (mid.start_s + mid.end_s) / 2)).toBe(3);
    expect(rowAt(chart.rows, 1e9)).toBe(chart.rows.length - 1);
  });

  it('copes with songs without lyrics, chords or bars', () => {
    const inst = makeScore({ noMelody: true, bars: 8 });
    const chart = buildChart(inst, arrange(inst, settings('guitar')));
    expect(chart.rows.every((r) => r.kind === 'bars')).toBe(true);
    expect(chart.rows.flatMap((r) => (r.kind === 'bars' ? r.cells : [])).length).toBe(8);
    const empty: Score = { ...inst, bars: [], chords: [], sections: [], lyrics: [], melody: [] };
    expect(buildChart(empty, arrange(empty, settings('voice'))).rows).toEqual([]);
  });

  it('exports ChordPro with chords inline', () => {
    const arr = arrange(score, settings('guitar', { capo: 2, transpose: 2 }));
    const text = toChordPro(buildChart(score, arr), { title: 'Chart', artist: 'Me', key: 'D', capo: 2, tempo: 96 });
    expect(text).toContain('{title: Chart}');
    expect(text).toContain('{capo: 2}');
    expect(text).toMatch(/\[C\]/);
    expect(text).toContain('{start_of_chorus: Chorus}');
    expect(text).toContain('| C | G |');
  });
});

describe('chartFollowTop', () => {
  it('leaves a fully visible row alone', () => {
    expect(chartFollowTop(100, 40, 0, 500)).toBeNull();
    expect(chartFollowTop(1000, 40, 800, 500)).toBeNull();
  });

  it('scrolls a row below or above the view to about a third from the top', () => {
    // Row just below the fold (its bottom is hidden).
    expect(chartFollowTop(480, 40, 0, 500)).toBe(330);
    // Row above the view.
    expect(chartFollowTop(200, 40, 600, 500)).toBe(50);
    // Never above the start.
    expect(chartFollowTop(10, 40, 300, 500)).toBe(0);
  });
});
