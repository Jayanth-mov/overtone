/**
 * Meter ballistics and canvas drawing shared by the Levels panel (horizontal
 * stereo strip) and the Mixer channel strips (vertical).
 *
 * The engine returns instantaneous peak/RMS per channel; here they get meter
 * behaviour: instant attack, a steady release, a peak-hold line that falls
 * after a pause, and latching clip lights. Colours come from the theme tokens
 * (green → yellow → red, white peak hold), read once per canvas.
 */
import type { MeterReading } from '../../audio/types';

/** Release speed of the bars (dB per second). */
const RELEASE_DB_S = 26;
/** How long the peak-hold line stays before falling (ms). */
const HOLD_MS = 1500;
const HOLD_FALL_DB_S = 30;
/** Time constant of the RMS smoothing (s). */
const RMS_TAU_S = 0.25;
/** A sample at or above this linear level lights the clip indicator. */
export const CLIP_LEVEL = 0.999;
export const FLOOR_DB = -120;

export function toDb(linear: number): number {
  return linear > 1e-6 ? 20 * Math.log10(linear) : FLOOR_DB;
}

interface ChannelState {
  peakDb: number;
  rmsDb: number;
  rmsLin: number;
  holdDb: number;
  holdAt: number;
  clip: boolean;
}

export class MeterBallistics {
  readonly ch: [ChannelState, ChannelState];
  private last = -1;

  constructor() {
    const mk = (): ChannelState => ({ peakDb: FLOOR_DB, rmsDb: FLOOR_DB, rmsLin: 0, holdDb: FLOOR_DB, holdAt: 0, clip: false });
    this.ch = [mk(), mk()];
  }

  /** Feed one reading; returns true when anything visible changed. */
  update(r: MeterReading, nowMs: number): boolean {
    const dt = this.last < 0 ? 0 : Math.min(0.25, Math.max(0, (nowMs - this.last) / 1000));
    this.last = nowMs;
    let changed = false;
    for (let c = 0; c < 2; c++) {
      const s = this.ch[c];
      const before = s.peakDb + s.rmsDb + s.holdDb;
      const p = toDb(r.peak[c]);
      s.peakDb = p >= s.peakDb ? p : Math.max(p, s.peakDb - RELEASE_DB_S * dt);
      const a = dt > 0 ? 1 - Math.exp(-dt / RMS_TAU_S) : 1;
      s.rmsLin += (r.rms[c] - s.rmsLin) * a;
      s.rmsDb = toDb(s.rmsLin);
      if (p >= s.holdDb) {
        s.holdDb = p;
        s.holdAt = nowMs;
      } else if (nowMs - s.holdAt > HOLD_MS) {
        s.holdDb = Math.max(FLOOR_DB, s.holdDb - HOLD_FALL_DB_S * dt);
      }
      if (r.peak[c] >= CLIP_LEVEL && !s.clip) {
        s.clip = true;
        changed = true;
      }
      if (Math.abs(before - (s.peakDb + s.rmsDb + s.holdDb)) > 0.01) changed = true;
    }
    return changed;
  }

  resetClip(): void {
    for (const s of this.ch) {
      s.clip = false;
      s.holdDb = FLOOR_DB;
    }
  }

  get clipped(): boolean {
    return this.ch[0].clip || this.ch[1].clip;
  }

  /** True when everything has decayed to the floor (nothing left to animate). */
  get idle(): boolean {
    return this.ch.every((s) => s.peakDb <= FLOOR_DB + 1 && s.holdDb <= FLOOR_DB + 1 && s.rmsLin < 1e-6);
  }
}

export interface MeterColors {
  bg: string;
  green: string;
  yellow: string;
  red: string;
  hold: string;
  scale: string;
  tick: string;
  clipOff: string;
  clipOn: string;
  border: string;
}

/**
 * Read the meter colours from the theme tokens (computed on the given element).
 * No literal colours here: a missing token falls back to the element's own text
 * colour (itself from the theme), and to the canvas keyword `currentcolor`.
 */
export function readMeterColors(el: Element): MeterColors {
  const cs = getComputedStyle(el);
  const fallback = cs.color?.trim() || 'currentcolor';
  const v = (name: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    bg: v('--ot-meter-bg'),
    green: v('--ot-meter-green'),
    yellow: v('--ot-meter-yellow'),
    red: v('--ot-meter-red'),
    hold: v('--ot-meter-peak'),
    scale: v('--ot-scale-text'),
    tick: v('--ot-border-strong'),
    clipOff: v('--ot-bg-control'),
    clipOn: v('--ot-meter-red'),
    border: v('--ot-border-subtle'),
  };
}

/** Canvas font for meter scale labels from the theme tokens (small UI size, UI font family). */
export function readMeterFont(el: Element): string {
  const cs = getComputedStyle(el);
  const size = cs.getPropertyValue('--ot-font-size-xs').trim() || '10px';
  const family = cs.getPropertyValue('--ot-font').trim() || cs.fontFamily?.trim() || 'sans-serif';
  return `${size} ${family}`;
}

/** Fraction 0..1 of a dB value on a linear-in-dB scale from floorDb to topDb. */
export function dbFraction(db: number, floorDb: number, topDb = 0): number {
  if (!(db > floorDb)) return 0;
  return Math.min(1, (db - floorDb) / (topDb - floorDb));
}

/** Maps a dB value to a position 0..1 along a meter (0 = bottom/left). */
export type MeterScale = (db: number) => number;

/** A scale linear in dB from floorDb (0) to topDb (1). */
export function linearScale(floorDb: number, topDb = 0): MeterScale {
  return (db) => dbFraction(db, floorDb, topDb);
}

/** dB where the bar colour changes (green → yellow → red). */
const YELLOW_DB = -12;
const RED_DB = -3;

export interface BarGeometry {
  /** Bar rectangle in CSS pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  vertical: boolean;
}

function gradientFor(ctx: CanvasRenderingContext2D, g: BarGeometry, colors: MeterColors, scale: MeterScale) {
  const grad = g.vertical ? ctx.createLinearGradient(0, g.y + g.h, 0, g.y) : ctx.createLinearGradient(g.x, 0, g.x + g.w, 0);
  const fy = Math.min(1, Math.max(0, scale(YELLOW_DB)));
  const fr = Math.min(1, Math.max(fy, scale(RED_DB)));
  grad.addColorStop(0, colors.green);
  grad.addColorStop(Math.max(0, fy - 0.04), colors.green);
  grad.addColorStop(fy, colors.yellow);
  grad.addColorStop(Math.max(fy, fr - 0.02), colors.yellow);
  grad.addColorStop(fr, colors.red);
  grad.addColorStop(1, colors.red);
  return grad;
}

/** Draw one meter bar: RMS solid, peak translucent, hold line. */
export function drawBar(
  ctx: CanvasRenderingContext2D,
  g: BarGeometry,
  s: { peakDb: number; rmsDb: number; holdDb: number },
  colors: MeterColors,
  scale: MeterScale,
): void {
  ctx.fillStyle = colors.bg;
  ctx.fillRect(g.x, g.y, g.w, g.h);
  const grad = gradientFor(ctx, g, colors, scale);
  const fill = (frac: number) => {
    if (frac <= 0) return;
    if (g.vertical) {
      const hh = g.h * frac;
      ctx.fillRect(g.x, g.y + g.h - hh, g.w, hh);
    } else ctx.fillRect(g.x, g.y, g.w * frac, g.h);
  };
  ctx.fillStyle = grad;
  ctx.globalAlpha = 0.45;
  fill(Math.min(1, scale(s.peakDb)));
  ctx.globalAlpha = 1;
  fill(Math.min(1, scale(s.rmsDb)));
  const hf = Math.min(1, scale(s.holdDb));
  if (hf > 0) {
    ctx.fillStyle = s.holdDb >= RED_DB ? colors.red : colors.hold;
    if (g.vertical) ctx.fillRect(g.x, Math.round(g.y + g.h - g.h * hf), g.w, 1.5);
    else ctx.fillRect(Math.min(g.x + g.w - 1.5, g.x + g.w * hf), g.y, 1.5, g.h);
  }
}

/**
 * Whether a meter canvas is on screen. Docked panels stay mounted while their
 * tab is in the background (the dock takes their element off the page), so
 * meters check this every frame and skip reading and drawing while hidden.
 */
export function isDisplayed(canvas: HTMLCanvasElement): boolean {
  return canvas.isConnected && canvas.clientWidth > 0 && canvas.clientHeight > 0;
}

/** Size a canvas to its CSS box at the device pixel ratio; returns the 2D context scaled to CSS pixels. */
export function fitCanvas(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.max(1, Math.min(3, globalThis.devicePixelRatio || 1));
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}
