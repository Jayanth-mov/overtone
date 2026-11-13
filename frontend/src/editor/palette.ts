/**
 * Canvas colours and fonts, read from the design tokens in theme/tokens.css.
 * Canvases cannot use CSS variables directly, so renderers take a Palette built
 * from the computed :root styles. Nothing here hard-codes a colour: a missing
 * token resolves to a neutral CSS keyword so the problem is visible, not hidden.
 */

export interface Palette {
  editorBg: string;
  wave: string;
  waveOutline: string;
  waveDim: string;
  waveCenter: string;
  grid: string;
  gridStrong: string;
  rulerBg: string;
  rulerText: string;
  playhead: string;
  selection: string;
  selectionEdge: string;
  loop: string;
  scaleText: string;
  laneSection: string;
  laneChord: string;
  laneChordText: string;
  laneBeat: string;
  laneDownbeat: string;
  text: string;
  textStrong: string;
  textDim: string;
  textFaint: string;
  border: string;
  borderSubtle: string;
  borderStrong: string;
  bgPanel: string;
  bgPanelAlt: string;
  bgInset: string;
  bgHeader: string;
  bgControl: string;
  accent: string;
  accentBg: string;
  stems: Record<string, string>;
  font: string;
  fontMono: string;
}

const TOKENS: Record<Exclude<keyof Palette, 'stems' | 'font' | 'fontMono'>, string> = {
  editorBg: '--ot-editor-bg',
  wave: '--ot-wave',
  waveOutline: '--ot-wave-outline',
  waveDim: '--ot-wave-dim',
  waveCenter: '--ot-wave-center',
  grid: '--ot-grid',
  gridStrong: '--ot-grid-strong',
  rulerBg: '--ot-ruler-bg',
  rulerText: '--ot-ruler-text',
  playhead: '--ot-playhead',
  selection: '--ot-selection',
  selectionEdge: '--ot-selection-edge',
  loop: '--ot-loop',
  scaleText: '--ot-scale-text',
  laneSection: '--ot-lane-section',
  laneChord: '--ot-lane-chord',
  laneChordText: '--ot-lane-chord-text',
  laneBeat: '--ot-lane-beat',
  laneDownbeat: '--ot-lane-downbeat',
  text: '--ot-text',
  textStrong: '--ot-text-strong',
  textDim: '--ot-text-dim',
  textFaint: '--ot-text-faint',
  border: '--ot-border',
  borderSubtle: '--ot-border-subtle',
  borderStrong: '--ot-border-strong',
  bgPanel: '--ot-bg-panel',
  bgPanelAlt: '--ot-bg-panel-alt',
  bgInset: '--ot-bg-inset',
  bgHeader: '--ot-bg-header',
  bgControl: '--ot-bg-control',
  accent: '--ot-accent',
  accentBg: '--ot-accent-bg',
};

const STEMS = ['mix', 'vocals', 'drums', 'bass', 'guitar', 'piano', 'other'];

let cached: Palette | null = null;

function readVar(style: CSSStyleDeclaration | null, name: string): string {
  return style?.getPropertyValue(name).trim() ?? '';
}

/** The current palette (cached once the tokens stylesheet has loaded). */
export function getPalette(): Palette {
  if (cached) return cached;
  const style =
    typeof document !== 'undefined' && typeof getComputedStyle === 'function'
      ? getComputedStyle(document.documentElement)
      : null;
  const loaded = readVar(style, '--ot-editor-bg') !== '';
  const p = {} as Palette;
  for (const [key, token] of Object.entries(TOKENS)) {
    (p as unknown as Record<string, string>)[key] = readVar(style, token) || 'gray';
  }
  p.stems = {};
  for (const stem of STEMS) p.stems[stem] = readVar(style, `--ot-stem-${stem}`) || 'gray';
  p.font = readVar(style, '--ot-font') || 'system-ui, sans-serif';
  p.fontMono = readVar(style, '--ot-font-mono') || 'monospace';
  // Only cache a complete palette; before the stylesheet loads, try again next time.
  if (loaded) cached = p;
  return p;
}

/** Forget the cached palette (e.g. after a theme change). */
export function resetPalette() {
  cached = null;
}

/** Colour for a stem track; unknown stems use the "other" colour. */
export function stemColor(p: Palette, stem: string): string {
  return p.stems[stem] ?? p.stems.other;
}

/** `color` with its alpha multiplied by `alpha`. Accepts #rgb, #rrggbb, #rrggbbaa, rgb() and rgba(). */
export function withAlpha(color: string, alpha: number): string {
  const c = color.trim();
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 1;
  if (c.startsWith('#')) {
    const hex = c.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      r = parseInt(hex[0] + hex[0], 16);
      g = parseInt(hex[1] + hex[1], 16);
      b = parseInt(hex[2] + hex[2], 16);
      if (hex.length === 4) a = parseInt(hex[3] + hex[3], 16) / 255;
    } else if (hex.length === 6 || hex.length === 8) {
      r = parseInt(hex.slice(0, 2), 16);
      g = parseInt(hex.slice(2, 4), 16);
      b = parseInt(hex.slice(4, 6), 16);
      if (hex.length === 8) a = parseInt(hex.slice(6, 8), 16) / 255;
    } else {
      return c;
    }
  } else {
    const m = /^rgba?\(([^)]+)\)$/i.exec(c);
    if (!m) return c;
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length < 3 || parts.slice(0, 3).some((n) => !Number.isFinite(n))) return c;
    [r, g, b] = parts;
    if (parts.length >= 4 && Number.isFinite(parts[3])) a = parts[3];
  }
  const out = Math.max(0, Math.min(1, a * alpha));
  return `rgba(${r}, ${g}, ${b}, ${Number(out.toFixed(3))})`;
}

/** Canvas font string, e.g. font(p, 11) -> "11px -apple-system, …". */
export function font(p: Palette, sizePx: number, weight: number | string = 400, mono = false): string {
  return `${weight} ${sizePx}px ${mono ? p.fontMono : p.font}`;
}
