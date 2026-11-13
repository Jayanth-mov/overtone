/**
 * Layout of the Editor's timeline header (ruler + musical lanes) and of the
 * labels inside the lanes. Pure functions; unit-tested in lanes.test.ts.
 *
 *   ┌ ruler ───────────────────────────────┐  RULER_HEIGHT
 *   ├ sections  [Intro][Verse 1   ][Chorus ]┤  shown when toggled on and the score has sections
 *   ├ chords    | C | G | Am | F |          ┤  … chords
 *   ├ lyrics    when  the  night  has  come ┤  … lyric words
 *   └───────────────────────────────────────┘
 * The "beats" toggle has no row of its own: it draws bar/beat grid lines through
 * the lanes, the waveform, the spectral display and the clips.
 */
import type { ViewState } from '../state/view';
import type { ChordSpan, SectionSpan, Span, WordSpan } from './scoreData';
import { firstEndingAfter, spanAt } from './scoreData';

export type LaneId = 'sections' | 'chords' | 'lyrics';
export type HeaderRegion = 'ruler' | LaneId | 'body';

export const RULER_HEIGHT = 24;
export const LANE_HEIGHT: Record<LaneId, number> = { sections: 18, chords: 20, lyrics: 18 };
export const LANE_ORDER: LaneId[] = ['sections', 'chords', 'lyrics'];
export const LANE_TITLE: Record<LaneId, string> = { sections: 'Sections', chords: 'Chords', lyrics: 'Lyrics' };

export interface LaneRow {
  id: LaneId;
  top: number;
  height: number;
}

export interface HeaderLayout {
  rulerHeight: number;
  lanes: LaneRow[];
  /** Total header height (ruler + lanes). */
  height: number;
}

/**
 * Which lanes are shown, top to bottom: a lane needs its toggle on and data to
 * show (an empty lane would only waste vertical space).
 */
export function layoutHeader(
  show: ViewState['showLanes'],
  available: Partial<Record<LaneId, boolean>>,
  rulerHeight = RULER_HEIGHT,
): HeaderLayout {
  const lanes: LaneRow[] = [];
  let y = rulerHeight;
  for (const id of LANE_ORDER) {
    if (!show[id] || !available[id]) continue;
    lanes.push({ id, top: y, height: LANE_HEIGHT[id] });
    y += LANE_HEIGHT[id];
  }
  return { rulerHeight, lanes, height: y };
}

/** What lies at `y` css px below the top of the header. */
export function regionAt(layout: HeaderLayout, y: number): HeaderRegion {
  if (y < layout.rulerHeight) return 'ruler';
  for (const lane of layout.lanes) if (y >= lane.top && y < lane.top + lane.height) return lane.id;
  return 'body';
}

/**
 * The text to draw in a box `maxWidth` px wide: the label itself, else the first
 * alternative that fits, else the label cut with an ellipsis (at least two
 * characters), else nothing.
 */
export function fitLabel(
  label: string,
  maxWidth: number,
  measure: (s: string) => number,
  alternatives: string[] = [],
): string | null {
  if (!(maxWidth > 0) || !label) return null;
  if (measure(label) <= maxWidth) return label;
  for (const alt of alternatives) if (alt && measure(alt) <= maxWidth) return alt;
  const chars = Array.from(label);
  for (let n = chars.length - 1; n >= 2; n--) {
    const s = `${chars.slice(0, n).join('')}…`;
    if (measure(s) <= maxWidth) return s;
  }
  return null;
}

export interface PlacedLabel {
  index: number;
  x: number;
  width: number;
  text: string;
}

/**
 * Greedy left-to-right placement of lyric words: each visible word is drawn at
 * its onset unless it would collide with the previous label (then it is
 * skipped, and drawn once the user zooms in). Words that start left of the view
 * but are still sounding stick to the left edge.
 */
export function layoutWords(
  words: WordSpan[],
  view: Span,
  width: number,
  toX: (t: number) => number,
  measure: (s: string) => number,
  gap = 6,
): PlacedLabel[] {
  const placed: PlacedLabel[] = [];
  let right = -Infinity;
  for (let i = firstEndingAfter(words, view.start); i < words.length; i++) {
    const w = words[i];
    if (w.start > view.end) break;
    const x = Math.max(0, toX(w.start));
    if (x > width) break;
    if (x < right + gap) continue;
    const tw = measure(w.text);
    placed.push({ index: i, x, width: tw, text: w.text });
    right = x + tw;
  }
  return placed;
}

export interface BoxLabel {
  index: number;
  /** Box extent in css px, clipped to [0, width]. */
  x0: number;
  x1: number;
  /** Text x (sticky: never left of the visible area), or null when nothing fits. */
  textX: number;
  text: string | null;
}

/** Boxes for sections or chords in view, with fitted labels. */
export function layoutBoxes(
  spans: (SectionSpan | ChordSpan)[],
  view: Span,
  width: number,
  toX: (t: number) => number,
  measure: (s: string) => number,
  padding = 4,
): BoxLabel[] {
  const out: BoxLabel[] = [];
  for (let i = firstEndingAfter(spans, view.start); i < spans.length; i++) {
    const s = spans[i];
    if (s.start > view.end) break;
    const rawX0 = toX(s.start);
    const rawX1 = toX(s.end);
    const x0 = Math.max(0, rawX0);
    const x1 = Math.min(width, rawX1);
    if (x1 - x0 < 1) continue;
    const textX = x0 + padding;
    const room = x1 - textX - padding / 2;
    const alt = 'simple' in s && s.simple !== s.label ? [s.simple] : [];
    out.push({ index: i, x0, x1, textX, text: fitLabel(s.label, room, measure, alt) });
  }
  return out;
}

/** The item a double-click in a lane (or the body) selects, as a time span. */
export function spanForDoubleClick(
  region: HeaderRegion,
  t: number,
  data: { sections: SectionSpan[]; chords: ChordSpan[]; words: WordSpan[]; lines: Span[]; barAt: (t: number) => Span | null },
): Span | null {
  const pick = (spans: Span[]) => {
    const i = spanAt(spans, t);
    return i >= 0 ? { start: spans[i].start, end: spans[i].end } : null;
  };
  switch (region) {
    case 'sections':
      return pick(data.sections);
    case 'chords':
      return pick(data.chords);
    case 'lyrics':
      return pick(data.words) ?? pick(data.lines);
    case 'ruler':
      return null;
    default:
      return pick(data.sections) ?? pick(data.chords) ?? data.barAt(t);
  }
}

/**
 * Colour family for a section label so repeats share a colour (every Chorus
 * looks the same). Returns a stem-colour token name, used with low alpha.
 */
export function sectionColorKey(label: string): 'vocals' | 'drums' | 'bass' | 'guitar' | 'piano' | 'other' {
  const l = label.toLowerCase().replace(/[^a-z]/g, '');
  if (l.startsWith('chorus') || l.startsWith('refrain') || l.startsWith('hook')) return 'vocals';
  if (l.startsWith('prechorus') || l.startsWith('build')) return 'bass';
  if (l.startsWith('verse')) return 'piano';
  if (l.startsWith('bridge') || l.startsWith('break')) return 'drums';
  if (l.startsWith('solo') || l.startsWith('instrumental')) return 'guitar';
  if (l.startsWith('intro') || l.startsWith('outro') || l.startsWith('coda') || l.startsWith('ending')) return 'other';
  // Letter labels (A, B, C…) and anything else: stable hash into the palette.
  const keys = ['piano', 'vocals', 'drums', 'bass', 'guitar', 'other'] as const;
  let h = 0;
  for (const ch of l || label) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return keys[h % keys.length];
}
