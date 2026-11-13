/**
 * Canvas plumbing for the practice lanes: device-pixel sizing, one shared
 * animation-frame loop (the engine's subscribeFrame), and theme colours read
 * from the CSS tokens so canvases follow tokens.css like the DOM does.
 */
import { useEffect, useRef } from 'react';
import { subscribeFrame } from '../../audio/hooks';

const TOKENS = [
  'editor-bg',
  'grid',
  'grid-strong',
  'ruler-bg',
  'ruler-text',
  'playhead',
  'lane-section',
  'lane-chord',
  'lane-chord-text',
  'note-target',
  'note-hit',
  'note-miss',
  'note-pending',
  'live-pitch',
  'text',
  'text-strong',
  'text-dim',
  'text-faint',
  'accent',
  'accent-bg',
  'bg-inset',
  'bg-panel',
  'bg-panel-alt',
  'border',
  'border-subtle',
  'border-strong',
  'meter-bg',
  'meter-green',
  'meter-yellow',
  'meter-red',
  'meter-peak',
  'stem-piano',
  'stem-bass',
  'stem-vocals',
  'stem-guitar',
  'warn',
  'loop',
  'font',
  'font-mono',
] as const;

export type Palette = Record<(typeof TOKENS)[number], string>;

/** Resolve the theme tokens for an element (falls back to neutral greys outside a themed document). */
export function readPalette(el: Element): Palette {
  const cs = getComputedStyle(el);
  const out = {} as Palette;
  for (const t of TOKENS) {
    const v = cs.getPropertyValue(`--ot-${t}`).trim();
    out[t] = v || (t === 'font' || t === 'font-mono' ? 'sans-serif' : '#808080');
  }
  return out;
}

/** `color` with an alpha, for hex or rgb() token values. */
export function withAlpha(color: string, alpha: number): string {
  const c = color.trim();
  if (c.startsWith('#')) {
    let hex = c.slice(1);
    if (hex.length === 3) hex = hex.replace(/./g, (x) => x + x);
    const n = parseInt(hex.slice(0, 6), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }
  const m = /rgba?\(([^)]+)\)/.exec(c);
  if (m) {
    const [r, g, b] = m[1].split(',').map((x) => x.trim());
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return c;
}

export interface DrawContext {
  g: CanvasRenderingContext2D;
  w: number;
  h: number;
  /** Song time from the engine for this frame. */
  time: number;
  palette: Palette;
  now: number;
}

/**
 * Size a canvas to its box at device resolution and call `draw` on every
 * animation frame. Returns the ref for the <canvas>.
 */
export function useLaneCanvas(draw: (dc: DrawContext) => void) {
  const ref = useRef<HTMLCanvasElement>(null);
  const drawRef = useRef(draw);
  drawRef.current = draw;
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let g: CanvasRenderingContext2D | null = null;
    try {
      g = canvas.getContext('2d');
    } catch {
      g = null;
    }
    if (!g) return; // no 2D canvas (test DOM)
    const ctx2d = g;
    let w = 1;
    let h = 1;
    let dpr = 1;
    let palette = readPalette(canvas);
    const resize = () => {
      const r = canvas.getBoundingClientRect();
      dpr = window.devicePixelRatio || 1;
      w = Math.max(1, Math.floor(r.width));
      h = Math.max(1, Math.floor(r.height));
      const pw = Math.round(w * dpr);
      const ph = Math.round(h * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      palette = readPalette(canvas);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    const unsub = subscribeFrame((time, now) => {
      ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      try {
        drawRef.current({ g: ctx2d, w, h, time, palette, now });
      } catch (err) {
        console.error('practice: lane draw failed', err);
      }
    });
    return () => {
      ro.disconnect();
      unsub();
    };
  }, []);
  return ref;
}

/** Rounded rectangle path (no fill/stroke). */
export function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  g.beginPath();
  g.moveTo(x + rr, y);
  g.lineTo(x + w - rr, y);
  g.quadraticCurveTo(x + w, y, x + w, y + rr);
  g.lineTo(x + w, y + h - rr);
  g.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  g.lineTo(x + rr, y + h);
  g.quadraticCurveTo(x, y + h, x, y + h - rr);
  g.lineTo(x, y + rr);
  g.quadraticCurveTo(x, y, x + rr, y);
  g.closePath();
}

/** Draw the bar/beat grid and the top ruler (bar numbers, section labels) for a time window. */
export function drawGridAndRuler(
  dc: DrawContext,
  opts: {
    bars: { start_s: number; end_s: number; beats_s: number[]; index: number; pickup: boolean }[];
    sections: { label: string; start: number; end: number }[];
    x: (song: number) => number;
    t0: number;
    t1: number;
    left: number;
    top: number;
    rulerH: number;
    bottom: number;
  },
): void {
  const { g, w, palette } = dc;
  const { bars, x, t0, t1, left, top, rulerH, bottom } = opts;
  // Ruler background.
  g.fillStyle = palette['ruler-bg'];
  g.fillRect(left, top, w - left, rulerH);
  g.font = `10px ${palette['font']}`;
  g.textBaseline = 'middle';
  const hasPickup = bars[0]?.pickup ?? false;
  for (const bar of bars) {
    if (bar.end_s < t0 || bar.start_s > t1) continue;
    bar.beats_s.forEach((b, i) => {
      if (b < t0 || b > t1) return;
      const bx = Math.round(x(b)) + 0.5;
      if (bx < left) return;
      g.strokeStyle = i === 0 ? palette['grid-strong'] : palette['grid'];
      g.beginPath();
      g.moveTo(bx, top + rulerH);
      g.lineTo(bx, bottom);
      g.stroke();
      if (i === 0) {
        g.fillStyle = palette['ruler-text'];
        g.fillText(String(hasPickup ? bar.index : bar.index + 1), bx + 3, top + rulerH * 0.7);
        g.strokeStyle = palette['ruler-text'];
        g.beginPath();
        g.moveTo(bx, top + rulerH * 0.45);
        g.lineTo(bx, top + rulerH);
        g.stroke();
      }
    });
  }
  // Section tags along the top half of the ruler.
  for (const s of opts.sections) {
    if (s.end < t0 || s.start > t1) continue;
    const sx = Math.max(left, x(s.start));
    const ex = Math.min(w, x(s.end));
    if (ex - sx < 4) continue;
    g.fillStyle = palette['lane-section'];
    g.fillRect(sx, top, ex - sx - 1, rulerH * 0.42);
    g.fillStyle = palette['text-strong'];
    g.save();
    g.beginPath();
    g.rect(sx, top, ex - sx - 2, rulerH * 0.42);
    g.clip();
    g.font = `9px ${palette['font']}`;
    g.fillText(s.label, sx + 3, top + rulerH * 0.22);
    g.restore();
  }
  g.strokeStyle = palette['border-subtle'];
  g.beginPath();
  g.moveTo(left, top + rulerH + 0.5);
  g.lineTo(w, top + rulerH + 0.5);
  g.stroke();
}

/** The red playhead line with a small handle in the ruler. */
export function drawPlayhead(dc: DrawContext, px: number, top: number, bottom: number, rulerH: number): void {
  const { g, palette } = dc;
  const x = Math.round(px) + 0.5;
  g.strokeStyle = palette['playhead'];
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(x, top);
  g.lineTo(x, bottom);
  g.stroke();
  g.fillStyle = palette['playhead'];
  g.beginPath();
  g.moveTo(x - 5, top);
  g.lineTo(x + 5, top);
  g.lineTo(x + 5, top + rulerH - 6);
  g.lineTo(x, top + rulerH);
  g.lineTo(x - 5, top + rulerH - 6);
  g.closePath();
  g.fill();
}
