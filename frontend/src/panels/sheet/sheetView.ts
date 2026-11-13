/**
 * Imperative wrapper around alphaTab for the Sheet panel.
 *
 * - renders alphaTex (parsed first, so syntax problems surface as messages);
 * - never uses alphaTab's player: our audio engine owns the clock, and the
 *   panel draws its own cursor from the bounds lookup (see cursor.ts);
 * - dark theme: alphaTab's colours and fonts come from the design tokens;
 * - reports clicks on beats so the panel can seek the engine;
 * - draws what it was given while the panel was a background tab (0 px wide)
 *   once it is shown (RedrawWhenShown), and never scrolls the page.
 */
import * as alphaTab from '@coderline/alphatab';
import { mergeBeats, type BarGeom, type BeatX, type SheetGeometry } from './cursor';
import type { SheetLayout } from '../../state/interpretation';

/** Short stable hash of a string (FNV-1a), used to tag renders. */
export function texKey(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export interface SheetViewCallbacks {
  onRenderStart?: () => void;
  /** `key` identifies the alphaTex that was rendered (see texKey). */
  onRenderDone?: (geometry: SheetGeometry, ms: number, key: string | null) => void;
  onError?: (message: string) => void;
  /** A beat was clicked: bar index and the beat's start in alphaTab ticks (960/quarter). */
  onBeatClick?: (barIndex: number, playbackStart: number) => void;
}

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Parse a CSS colour (#rgb, #rrggbb, #rrggbbaa, rgb(), rgba()). */
export function parseCssColor(value: string): Rgba | null {
  const v = value.trim();
  let m = /^#([0-9a-f]{3,8})$/i.exec(v);
  if (m) {
    let hex = m[1];
    if (hex.length === 3 || hex.length === 4) hex = [...hex].map((c) => c + c).join('');
    if (hex.length !== 6 && hex.length !== 8) return null;
    const n = (i: number) => parseInt(hex.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: hex.length === 8 ? n(6) : 255 };
  }
  m = /^rgba?\(([^)]+)\)$/i.exec(v);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length < 3 || parts.slice(0, 3).some((x) => !Number.isFinite(x))) return null;
    const a = parts.length > 3 && Number.isFinite(parts[3]) ? (parts[3] <= 1 ? parts[3] * 255 : parts[3]) : 255;
    return { r: parts[0], g: parts[1], b: parts[2], a: Math.round(a) };
  }
  return null;
}

/** A design token as an alphaTab colour, or null when the token is not defined (alphaTab keeps its default). */
export function tokenColor(name: string): alphaTab.model.Color | null {
  if (typeof document === 'undefined') return null;
  const c = parseCssColor(getComputedStyle(document.documentElement).getPropertyValue(name));
  return c ? new alphaTab.model.Color(c.r, c.g, c.b, c.a) : null;
}

const UI_FONTS = ['Helvetica Neue', 'Helvetica', 'Arial', 'sans-serif'];

function font(size: number, bold = false, italic = false): alphaTab.model.Font {
  const f = new alphaTab.model.Font(
    UI_FONTS[0],
    size,
    italic ? alphaTab.model.FontStyle.Italic : alphaTab.model.FontStyle.Plain,
    bold ? alphaTab.model.FontWeight.Bold : alphaTab.model.FontWeight.Regular,
  );
  f.families = UI_FONTS;
  return f;
}

/** Theme colours: alphaTab resource → design token (src/theme/tokens.css). */
const THEME_COLORS = [
  ['mainGlyphColor', '--ot-text-strong'],
  ['secondaryGlyphColor', '--ot-text-dim'],
  ['staffLineColor', '--ot-text-faint'],
  ['barSeparatorColor', '--ot-text-dim'],
  ['barNumberColor', '--ot-text-dim'],
  ['scoreInfoColor', '--ot-text'],
] as const;

/** Apply the Overtone dark theme to alphaTab's rendering resources (colours from the tokens). */
export function applyTheme(settings: alphaTab.Settings): void {
  const res = settings.display.resources;
  for (const [resource, tokenName] of THEME_COLORS) {
    const color = tokenColor(tokenName);
    if (color) res[resource] = color;
    else console.warn(`sheet: design token ${tokenName} is not defined; alphaTab keeps its default colour`);
  }
  const E = alphaTab.NotationElement;
  res.elementFonts.set(E.ScoreTitle, font(20, true));
  res.elementFonts.set(E.ScoreSubTitle, font(12));
  res.elementFonts.set(E.ScoreArtist, font(12));
  res.elementFonts.set(E.EffectLyrics, font(13));
  res.elementFonts.set(E.EffectChordNames, font(13, true));
  res.elementFonts.set(E.EffectMarker, font(12, true));
  res.elementFonts.set(E.EffectCapo, font(11, false, true));
  res.elementFonts.set(E.EffectTempo, font(11));
  res.elementFonts.set(E.TrackNames, font(11));
  res.elementFonts.set(E.GuitarTuning, font(11));
  res.elementFonts.set(E.ChordDiagrams, font(11));
  res.elementFonts.set(E.BarNumber, font(10));
}

/**
 * Redraws a render that alphaTab skipped because its container had no width.
 *
 * A Sheet that is a background tab is taken off the page by the dock, so its
 * container measures 0 px. alphaTab skips rendering at width 0, and does not
 * reliably draw once the container is shown again: when its visibility
 * observer fires first, it adopts the new width without drawing, and its
 * resize handler then sees no change. So: remember that a render is owed until
 * alphaTab reports that drawing started, and when the container goes from no
 * width to some width with a render still owed, ask for it again (after a short
 * delay that leaves alphaTab's own resize handling the first go).
 */
export class RedrawWhenShown {
  private owed = false;
  private lastWidth: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    private readonly opts: {
      /** Current width of the container in px. */
      width: () => number;
      /** Ask alphaTab to draw the current score again (and call `requested()`). */
      redraw: () => void;
      delayMs?: number;
    },
  ) {
    this.lastWidth = opts.width();
  }

  /** A render was asked of alphaTab (it may be skipped if the container has no width). */
  requested(): void {
    this.owed = true;
  }

  /** alphaTab started drawing. */
  started(): void {
    this.owed = false;
  }

  /** The container was resized (or attached / detached). */
  resized(width: number = this.opts.width()): void {
    if (this.disposed) return;
    const was = this.lastWidth;
    this.lastWidth = width;
    if (!(width > 0) || was > 0 || !this.owed) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.disposed && this.owed && this.opts.width() > 0) this.opts.redraw();
    }, this.opts.delayMs ?? 80);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

export interface SheetViewOptions {
  zoom: number;
  layout: SheetLayout;
  /**
   * The element the sheet scrolls in. alphaTab's own player scrolling is off
   * (the panel follows playback itself); this only keeps alphaTab from ever
   * reaching for its default scroll element, the page (`html, body`).
   */
  scrollElement?: HTMLElement | null;
}

export class SheetView {
  readonly api: alphaTab.AlphaTabApi;
  private readonly cb: SheetViewCallbacks;
  private readonly unsubs: (() => void)[] = [];
  private readonly shown: RedrawWhenShown;
  private readonly resizeObserver: ResizeObserver | null = null;
  private renderStarted = 0;
  private lastTex: string | null = null;
  private destroyed = false;
  geometry: SheetGeometry = { bars: [], width: 0, height: 0 };

  constructor(container: HTMLElement, opts: SheetViewOptions, cb: SheetViewCallbacks) {
    this.cb = cb;
    const settings = new alphaTab.Settings();
    settings.core.engine = 'svg';
    settings.core.fontDirectory = '/font/';
    settings.core.includeNoteBounds = false;
    settings.core.logLevel = alphaTab.LogLevel.Warning;
    settings.player.playerMode = alphaTab.PlayerMode.Disabled;
    settings.player.enableCursor = false;
    settings.player.enableUserInteraction = true;
    // Never let alphaTab scroll anything itself (its default target is the page).
    settings.player.scrollMode = alphaTab.ScrollMode.Off;
    if (opts.scrollElement) settings.player.scrollElement = opts.scrollElement;
    settings.display.scale = opts.zoom;
    settings.display.layoutMode = opts.layout === 'horizontal' ? alphaTab.LayoutMode.Horizontal : alphaTab.LayoutMode.Page;
    settings.display.padding = [16, 16, 16, 16];
    // Standard tuning goes without saying; its caption would collide with the track names.
    settings.notation.elements.set(alphaTab.NotationElement.GuitarTuning, false);
    applyTheme(settings);
    this.api = new alphaTab.AlphaTabApi(container, settings);
    this.shown = new RedrawWhenShown({
      width: () => container.offsetWidth,
      redraw: () => {
        if (this.destroyed || !this.api.score) return;
        this.shown.requested();
        this.api.render();
      },
    });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.shown.resized());
      this.resizeObserver.observe(container);
    }
    this.unsubs.push(
      this.api.renderStarted.on(() => {
        this.shown.started();
        this.renderStarted = performance.now();
        this.cb.onRenderStart?.();
      }),
      this.api.postRenderFinished.on(() => {
        if (this.destroyed) return;
        this.geometry = this.readGeometry();
        this.cb.onRenderDone?.(this.geometry, performance.now() - this.renderStarted, this.lastTex === null ? null : texKey(this.lastTex));
      }),
      this.api.error.on((e) => this.cb.onError?.(e instanceof Error ? e.message : String(e))),
      this.api.beatMouseDown.on((beat) => {
        this.cb.onBeatClick?.(beat.voice.bar.index, beat.playbackStart);
      }),
    );
  }

  /** Parse and render alphaTex. Returns an error message when the source cannot be read. */
  render(tex: string): string | null {
    if (this.destroyed) return null;
    if (tex === this.lastTex) return null;
    let score: alphaTab.model.Score;
    try {
      score = alphaTab.importer.ScoreLoader.loadAlphaTex(tex, this.api.settings);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('alphaTex rejected', err);
      return msg;
    }
    this.lastTex = tex;
    this.shown.requested();
    this.api.renderScore(
      score,
      score.tracks.map((t) => t.index),
    );
    return null;
  }

  setDisplay(opts: { zoom: number; layout: SheetLayout }): void {
    if (this.destroyed) return;
    const d = this.api.settings.display;
    const layout = opts.layout === 'horizontal' ? alphaTab.LayoutMode.Horizontal : alphaTab.LayoutMode.Page;
    if (d.scale === opts.zoom && d.layoutMode === layout) return;
    d.scale = opts.zoom;
    d.layoutMode = layout;
    this.api.updateSettings();
    if (this.api.score) {
      this.shown.requested();
      this.api.render();
    }
  }

  private readGeometry(): SheetGeometry {
    const lookup = this.api.boundsLookup;
    const bars: (BarGeom | undefined)[] = [];
    let width = 0;
    let height = 0;
    if (!lookup) return { bars, width, height };
    lookup.staffSystems.forEach((system, si) => {
      const sb = system.realBounds;
      width = Math.max(width, sb.x + sb.w);
      height = Math.max(height, sb.y + sb.h);
      for (const mb of system.bars) {
        const box = mb.realBounds;
        const beats: BeatX[] = [];
        for (const bb of mb.bars) {
          for (const beat of bb.beats) beats.push({ offset: beat.beat.playbackStart / 2, x: beat.onNotesX });
        }
        bars[mb.index] = { index: mb.index, x: box.x, y: sb.y, w: box.w, h: sb.h, beats: mergeBeats(beats), system: si };
      }
    });
    return { bars, width, height };
  }

  destroy(): void {
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    this.shown.dispose();
    for (const u of this.unsubs) u();
    try {
      this.api.destroy();
    } catch {
      /* already torn down */
    }
  }
}
