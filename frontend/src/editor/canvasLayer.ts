/**
 * A canvas that is redrawn only when invalidated, at device-pixel resolution.
 *
 * - The backing store follows the element's css size × devicePixelRatio, so
 *   lines and text stay crisp on Retina screens (and after moving the window
 *   to a screen with a different DPR).
 * - `invalidate()` coalesces any number of change notifications into a single
 *   draw on the next animation frame; nothing redraws while nothing changes.
 * - Resizes redraw synchronously inside the ResizeObserver callback (before
 *   paint), so a resized canvas never flashes blank.
 */
import { useCallback, useEffect, useRef } from 'react';

/** Draw in css pixels: the context is already scaled by the DPR. */
export type DrawFn = (ctx: CanvasRenderingContext2D, width: number, height: number, dpr: number) => void;

export class CanvasLayer {
  private raf = 0;
  private w = 0;
  private h = 0;
  private dead = false;

  constructor(
    readonly canvas: HTMLCanvasElement,
    private readonly draw: DrawFn,
  ) {}

  get width(): number {
    return this.w;
  }

  get height(): number {
    return this.h;
  }

  /** Set the css size; redraws immediately when it changed. */
  resize(width: number, height: number) {
    const w = Math.max(0, width);
    const h = Math.max(0, height);
    if (w === this.w && h === this.h) return;
    this.w = w;
    this.h = h;
    this.renderNow();
  }

  /** Schedule a redraw on the next animation frame (coalesced). */
  invalidate() {
    if (this.dead || this.raf) return;
    if (typeof requestAnimationFrame === 'undefined') {
      this.renderNow();
      return;
    }
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.renderNow();
    });
  }

  renderNow() {
    if (this.dead) return;
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const bw = Math.round(this.w * dpr);
    const bh = Math.round(this.h * dpr);
    if (this.canvas.width !== bw) this.canvas.width = bw;
    if (this.canvas.height !== bh) this.canvas.height = bh;
    if (bw === 0 || bh === 0) return;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, bw, bh);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    try {
      this.draw(ctx, this.w, this.h, dpr);
    } catch (err) {
      console.error('Editor: canvas draw failed', err);
    }
  }

  destroy() {
    this.dead = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }
}

export interface CanvasLayerHandle {
  /** Attach to the <canvas>. Its parent element defines the size. */
  ref: (canvas: HTMLCanvasElement | null) => void | (() => void);
  /** Schedule a redraw. Stable across renders. */
  invalidate: () => void;
  /** Current css size of the canvas (0 before layout). */
  size: () => { width: number; height: number };
}

/**
 * React binding for CanvasLayer. `draw` may change every render; the latest one
 * is used at draw time, so callers keep their inputs in refs/stores and call
 * `invalidate()` when something visible changed.
 */
export function useCanvasLayer(draw: DrawFn): CanvasLayerHandle {
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const layerRef = useRef<CanvasLayer | null>(null);

  const ref = useCallback((canvas: HTMLCanvasElement | null) => {
    if (!canvas) return;
    const layer = new CanvasLayer(canvas, (ctx, w, h, dpr) => drawRef.current(ctx, w, h, dpr));
    layerRef.current = layer;
    const target = canvas.parentElement ?? canvas;
    const rect = target.getBoundingClientRect();
    layer.resize(rect.width, rect.height);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver((entries) => {
        for (const e of entries) layer.resize(e.contentRect.width, e.contentRect.height);
      });
      ro.observe(target);
    }
    return () => {
      ro?.disconnect();
      layer.destroy();
      if (layerRef.current === layer) layerRef.current = null;
    };
  }, []);

  // Redraw when the device pixel ratio changes (window moved to another screen, browser zoom).
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    let mq: MediaQueryList | null = null;
    const onChange = () => {
      layerRef.current?.renderNow();
      listen();
    };
    const listen = () => {
      mq?.removeEventListener('change', onChange);
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      mq.addEventListener('change', onChange);
    };
    listen();
    return () => mq?.removeEventListener('change', onChange);
  }, []);

  const invalidate = useCallback(() => layerRef.current?.invalidate(), []);
  const size = useCallback(
    () => ({ width: layerRef.current?.width ?? 0, height: layerRef.current?.height ?? 0 }),
    [],
  );
  return { ref, invalidate, size };
}
