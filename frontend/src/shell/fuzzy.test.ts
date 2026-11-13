import { describe, expect, it } from 'vitest';
import { matchQuery, matchToken, rankItems } from './fuzzy';

const titles = [
  'Import…',
  'Export MIDI',
  'Export MusicXML',
  'Export ChordPro',
  'Keyboard Shortcuts',
  'About Overtone',
  'Preferences…',
  'Show Practice Panel',
  'Workspace: Practice',
  'Time Display: Bars and Beats',
  'Zoom In',
  'Zoom Out Full',
];

const rank = (q: string) => rankItems(q, titles, (t) => ({ title: t })).map((r) => r.item);

describe('matchToken', () => {
  it('matches subsequences and reports positions', () => {
    expect(matchToken('imp', 'Import…')).toEqual({ score: expect.any(Number), indices: [0, 1, 2] });
    expect(matchToken('kbs', 'Keyboard Shortcuts')?.indices).toEqual([0, 3, 9]);
  });

  it('is case-insensitive and rejects non-subsequences', () => {
    expect(matchToken('MIDI', 'export midi')).not.toBeNull();
    expect(matchToken('xyz', 'Export MIDI')).toBeNull();
    expect(matchToken('toolong', 'tool')).toBeNull();
  });

  it('prefers word starts and consecutive runs over scattered letters', () => {
    const wordStart = matchToken('ms', 'Export MusicXML')!; // M(usic) … S? no: M + s inside
    const scattered = matchToken('ms', 'commands')!;
    expect(wordStart.score).toBeGreaterThan(scattered.score);
    const run = matchToken('zoom', 'Zoom In')!;
    const spread = matchToken('zoom', 'Zebra of other moons')!;
    expect(run.score).toBeGreaterThan(spread.score);
  });

  it('picks the best alignment, not the first one', () => {
    // "pr" should align to the word start "Practice", not the "p" in "Display".
    const m = matchToken('pr', 'Display Practice')!;
    expect(m.indices).toEqual([8, 9]);
  });
});

describe('matchQuery', () => {
  it('requires every token to match, in any order', () => {
    expect(matchQuery('midi exp', { title: 'Export MIDI' })).not.toBeNull();
    expect(matchQuery('midi zoom', { title: 'Export MIDI' })).toBeNull();
  });

  it('lets secondary text (category, keywords) satisfy a token', () => {
    const m = matchQuery('settings', { title: 'Preferences…', extra: ['Edit', 'settings', 'options'] });
    expect(m).not.toBeNull();
    expect(m!.titleIndices).toEqual([]);
  });

  it('matches everything for an empty query', () => {
    expect(matchQuery('   ', { title: 'Anything' })).toEqual({ score: 0, titleIndices: [] });
  });
});

describe('rankItems', () => {
  it('ranks the obvious command first', () => {
    expect(rank('imp')[0]).toBe('Import…');
    expect(rank('exp midi')[0]).toBe('Export MIDI');
    expect(rank('exxml')[0]).toBe('Export MusicXML');
    expect(rank('abt')[0]).toBe('About Overtone');
    expect(rank('kbs')[0]).toBe('Keyboard Shortcuts');
    expect(rank('pref')[0]).toBe('Preferences…');
    expect(rank('zoom out')[0]).toBe('Zoom Out Full');
  });

  it('drops items that do not match', () => {
    expect(rank('qqq')).toEqual([]);
    expect(rank('chordpro')).toEqual(['Export ChordPro']);
  });

  it('breaks ties with recently used items and keeps order for empty queries', () => {
    const recent = ['Zoom In', 'Import…'];
    const ranked = rankItems('', titles, (t) => ({ title: t }), (t) => recent.indexOf(t)).map((r) => r.item);
    expect(ranked.slice(0, 2)).toEqual(['Zoom In', 'Import…']);
    expect(ranked[2]).toBe('Export MIDI'); // then original order
  });
});
