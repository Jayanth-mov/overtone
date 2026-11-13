/**
 * Timeline pieces shared by both editor modes:
 * - TimelineHeader: ruler + lanes canvas (redrawn on view changes, and when the
 *   section/chord/word under the playhead changes, to highlight it)
 * - TimeOverlay: playhead (moved every frame without React), selection, loop range
 * - HScrollbar: horizontal scrollbar for the view window
 * - Overview: whole-song navigator with a draggable / resizable view window
 */
import { useEffect, useRef } from 'react';
import { engine } from '../../audio/engine';
import { subscribeFrame } from '../../audio/hooks';
import { selectVisibleRange, useView, type ViewState } from '../../state/view';
import { useCanvasLayer } from '../../editor/canvasLayer';
import { MIN_VIEW_SPAN, timeToX, wheelDeltaPx, wheelZoomFactor, xToTime } from '../../editor/coords';
import type { HeaderLayout } from '../../editor/lanes';
import { getPalette } from '../../editor/palette';
import type { PeakData } from '../../editor/peaks';
import { drawOverview } from '../../editor/render/audio';
import { drawLanes, drawRuler } from '../../editor/render/timeline';
import { spanAt, type EditorScoreData } from '../../editor/scoreData';

/** Subscribe to view-window changes (start, end, duration) outside React. */
export function onViewChange(cb: () => void): () => void {
  return useView.subscribe((s: ViewState, prev: ViewState) => {
    if (s.viewStart !== prev.viewStart || s.viewEnd !== prev.viewEnd || s.duration !== prev.duration) cb();
  });
}

// --------------------------------------------------------------------------- //
// Ruler + lanes
// --------------------------------------------------------------------------- //

export function TimelineHeader({ layout, data }: { layout: HeaderLayout; data: EditorScoreData | null }) {
  const timeFormat = useView((s) => s.timeFormat);
  const showGrid = useView((s) => s.showLanes.beats);
  const active = useRef({ section: -1, chord: -1, word: -1 });
  const props = useRef({ layout, data, timeFormat, showGrid });
  props.current = { layout, data, timeFormat, showGrid };

  const layer = useCanvasLayer((ctx, width, _height, dpr) => {
    const { layout: l, data: d, timeFormat: fmt, showGrid: grid } = props.current;
    const palette = getPalette();
    const view = selectVisibleRange(useView.getState());
    if (!(view.end > view.start)) {
      ctx.fillStyle = palette.rulerBg;
      ctx.fillRect(0, 0, width, l.height);
      return;
    }
    drawRuler(ctx, { width, height: l.rulerHeight, dpr, view, format: fmt, bars: d?.bars ?? null, palette });
    if (d && l.lanes.length) {
      drawLanes(ctx, { width, dpr, layout: l, view, data: d, palette, active: active.current, grid: grid ? d.grid : null });
    }
  });
  const { invalidate } = layer;

  useEffect(() => onViewChange(invalidate), [invalidate]);
  useEffect(() => invalidate(), [invalidate, layout, data, timeFormat, showGrid]);
  // Highlight the section / chord / word under the playhead; redraw only when one changes.
  useEffect(
    () =>
      subscribeFrame((t) => {
        const d = props.current.data;
        if (!d) return;
        const next = { section: spanAt(d.sections, t), chord: spanAt(d.chords, t), word: spanAt(d.words, t) };
        const cur = active.current;
        if (next.section !== cur.section || next.chord !== cur.chord || next.word !== cur.word) {
          active.current = next;
          invalidate();
        }
      }),
    [invalidate],
  );

  return <canvas ref={layer.ref} className="ot-ed-canvas" />;
}

// --------------------------------------------------------------------------- //
// Playhead, selection and loop overlay
// --------------------------------------------------------------------------- //

export function TimeOverlay({ rulerHeight }: { rulerHeight: number }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const selRef = useRef<HTMLDivElement>(null);
  const selRulerRef = useRef<HTMLDivElement>(null);
  const loopRef = useRef<HTMLDivElement>(null);
  const widthRef = useRef(0);
  const lastX = useRef<number | null>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const placeRange = (el: HTMLDivElement | null, range: { start: number; end: number } | null) => {
      if (!el) return;
      const w = widthRef.current;
      const view = selectVisibleRange(useView.getState());
      if (!range || !(w > 0) || !(view.end > view.start) || range.end < view.start || range.start > view.end) {
        el.style.display = 'none';
        return;
      }
      const x0 = Math.max(-2, timeToX(range.start, view, w));
      const x1 = Math.min(w + 2, timeToX(range.end, view, w));
      el.style.display = 'block';
      el.style.transform = `translateX(${x0}px)`;
      el.style.width = `${Math.max(1, x1 - x0)}px`;
    };

    const placeStatic = () => {
      const sel = useView.getState().selection;
      placeRange(selRef.current, sel);
      placeRange(selRulerRef.current, sel);
      const st = engine.getState();
      placeRange(loopRef.current, st.loopEnabled ? st.loop : null);
      lastX.current = null; // force the playhead to re-place on the next frame
    };

    const measure = () => {
      widthRef.current = root.clientWidth;
      placeStatic();
    };
    measure();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(root);
    }
    const offView = useView.subscribe((s, prev) => {
      if (
        s.selection !== prev.selection ||
        s.viewStart !== prev.viewStart ||
        s.viewEnd !== prev.viewEnd ||
        s.duration !== prev.duration
      ) {
        placeStatic();
      }
    });
    const offEngine = engine.subscribe(() => placeStatic());
    const offFrame = subscribeFrame((t) => {
      const el = playheadRef.current;
      if (!el) return;
      const w = widthRef.current;
      const view = selectVisibleRange(useView.getState());
      const visible = w > 0 && view.end > view.start && t >= view.start && t <= view.end;
      // Whole device pixels keep the 1 px line crisp (a half-pixel line renders as two dim ones).
      const dpr = window.devicePixelRatio || 1;
      const x = visible ? Math.round(timeToX(t, view, w) * dpr) / dpr : -1;
      if (x === lastX.current) return;
      lastX.current = x;
      if (!visible) {
        el.style.display = 'none';
        return;
      }
      el.style.display = 'block';
      el.style.transform = `translateX(${x}px)`;
    });
    return () => {
      ro?.disconnect();
      offView();
      offEngine();
      offFrame();
    };
  }, []);

  return (
    <div ref={rootRef} className="ot-ed-overlay" aria-hidden="true">
      <div ref={loopRef} className="ot-ed-loop" style={{ display: 'none' }} />
      <div ref={selRulerRef} className="ot-ed-sel-ruler" style={{ display: 'none', top: rulerHeight - 5 }} />
      <div ref={selRef} className="ot-ed-sel" style={{ display: 'none', top: rulerHeight }} />
      <div ref={playheadRef} className="ot-ed-playhead" style={{ display: 'none' }} data-testid="editor-playhead">
        <div className="ot-ed-playhead-handle" style={{ top: Math.max(0, rulerHeight - 12) }} />
      </div>
    </div>
  );
}

// --------------------------------------------------------------------------- //
// Horizontal scrollbar
// --------------------------------------------------------------------------- //

const MIN_THUMB = 18;

export function HScrollbar() {
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!track || !thumb) return;
    const geometry = () => {
      const s = useView.getState();
      const view = selectVisibleRange(s);
      const w = track.clientWidth;
      const d = s.duration;
      if (!(d > 0) || !(w > 0)) return null;
      const span = view.end - view.start;
      const thumbW = Math.min(w, Math.max(MIN_THUMB, (span / d) * w));
      const room = w - thumbW;
      const left = d - span > 0 ? (view.start / (d - span)) * room : 0;
      return { w, d, span, thumbW, room, left, view };
    };
    const place = () => {
      const g = geometry();
      const full = !g || g.span >= g.d - 1e-9;
      thumb.style.display = g ? 'block' : 'none';
      track.classList.toggle('is-full', full);
      if (!g) return;
      thumb.style.width = `${g.thumbW}px`;
      thumb.style.transform = `translateX(${g.left}px)`;
    };
    place();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(place);
      ro.observe(track);
    }
    const off = onViewChange(place);

    let drag: { offset: number } | null = null;
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const g = geometry();
      if (!g) return;
      e.preventDefault();
      const x = e.clientX - track.getBoundingClientRect().left;
      if (e.target === thumb) {
        drag = { offset: x - g.left };
        thumb.classList.add('is-dragging');
        try {
          track.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
      } else {
        // Click on the track pages left or right, like a native scrollbar.
        useView.getState().scrollBy((x < g.left ? -1 : 1) * g.span * 0.9);
      }
    };
    const onMove = (e: PointerEvent) => {
      if (!drag) return;
      const g = geometry();
      if (!g || g.room <= 0) return;
      const x = e.clientX - track.getBoundingClientRect().left - drag.offset;
      const start = (Math.min(Math.max(0, x), g.room) / g.room) * (g.d - g.span);
      useView.getState().setView(start, start + g.span);
    };
    const onUp = (e: PointerEvent) => {
      if (!drag) return;
      drag = null;
      thumb.classList.remove('is-dragging');
      try {
        track.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    };
    track.addEventListener('pointerdown', onDown);
    track.addEventListener('pointermove', onMove);
    track.addEventListener('pointerup', onUp);
    track.addEventListener('pointercancel', onUp);
    return () => {
      ro?.disconnect();
      off();
      track.removeEventListener('pointerdown', onDown);
      track.removeEventListener('pointermove', onMove);
      track.removeEventListener('pointerup', onUp);
      track.removeEventListener('pointercancel', onUp);
    };
  }, []);

  return (
    <div className="ot-ed-hscroll" data-timeline-ignore>
      <div className="ot-ed-hscroll-pad-left" />
      <div ref={trackRef} className="ot-ed-hscroll-track" role="scrollbar" aria-orientation="horizontal" aria-controls="ot-editor-main" aria-label="Scroll the view">
        <div ref={thumbRef} className="ot-ed-hscroll-thumb" />
      </div>
      <div className="ot-ed-hscroll-pad-right" />
    </div>
  );
}

// --------------------------------------------------------------------------- //
// Overview navigator
// --------------------------------------------------------------------------- //

const EDGE = 5;

export function Overview({
  duration,
  mix,
  stems,
}: {
  duration: number;
  mix: PeakData | null;
  /** Stem envelopes to draw instead of the mix (multitrack mode). */
  stems: { color: string; peaks: PeakData }[] | null;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const props = useRef({ duration, mix, stems });
  props.current = { duration, mix, stems };

  const layer = useCanvasLayer((ctx, width, height, dpr) => {
    const p = props.current;
    drawOverview(ctx, {
      width,
      height,
      dpr,
      duration: p.duration,
      view: selectVisibleRange(useView.getState()),
      mix: p.mix,
      stems: p.stems,
      palette: getPalette(),
    });
  });
  const { invalidate } = layer;
  useEffect(() => onViewChange(invalidate), [invalidate]);
  useEffect(() => invalidate(), [invalidate, duration, mix, stems]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    let lastX = -2;
    // Measured on resize, not per frame: reading layout inside the frame loop would force
    // a synchronous layout whenever another frame callback has just touched the DOM.
    let width = wrap.clientWidth;
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            width = wrap.clientWidth;
            lastX = -2;
          })
        : null;
    ro?.observe(wrap);
    const offFrame = subscribeFrame((t) => {
      const el = playheadRef.current;
      const d = props.current.duration;
      if (!el) return;
      const dpr = window.devicePixelRatio || 1;
      const x = d > 0 && width > 0 ? Math.round(Math.min(1, Math.max(0, t / d)) * width * dpr) / dpr : -1;
      if (x === lastX) return;
      lastX = x;
      el.style.display = x >= 0 ? 'block' : 'none';
      el.style.transform = `translateX(${x}px)`;
    });

    type Drag = { kind: 'pan'; offset: number } | { kind: 'left' | 'right' };
    let drag: Drag | null = null;
    const toTime = (clientX: number) => {
      const r = wrap.getBoundingClientRect();
      return xToTime(clientX - r.left, { start: 0, end: props.current.duration }, r.width);
    };
    const windowPx = () => {
      const s = useView.getState();
      const v = selectVisibleRange(s);
      const w = wrap.clientWidth;
      const full = { start: 0, end: s.duration };
      return { x0: timeToX(v.start, full, w), x1: timeToX(v.end, full, w), v };
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || !(props.current.duration > 0)) return;
      e.preventDefault();
      const x = e.clientX - wrap.getBoundingClientRect().left;
      const { x0, x1, v } = windowPx();
      if (Math.abs(x - x0) <= EDGE && x1 - x0 > 2 * EDGE) drag = { kind: 'left' };
      else if (Math.abs(x - x1) <= EDGE) drag = { kind: 'right' };
      else if (x > x0 && x < x1) drag = { kind: 'pan', offset: toTime(e.clientX) - v.start };
      else {
        // Jump: centre the window on the click, then keep dragging it.
        const span = v.end - v.start;
        const t = toTime(e.clientX);
        useView.getState().setView(t - span / 2, t + span / 2);
        drag = { kind: 'pan', offset: span / 2 };
      }
      try {
        wrap.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    };
    const onMove = (e: PointerEvent) => {
      if (!drag) {
        const x = e.clientX - wrap.getBoundingClientRect().left;
        const { x0, x1 } = windowPx();
        wrap.style.cursor = Math.abs(x - x0) <= EDGE || Math.abs(x - x1) <= EDGE ? 'ew-resize' : x > x0 && x < x1 ? 'grab' : 'pointer';
        return;
      }
      const s = useView.getState();
      const v = selectVisibleRange(s);
      const t = Math.min(Math.max(0, toTime(e.clientX)), s.duration);
      if (drag.kind === 'pan') {
        const span = v.end - v.start;
        s.setView(t - drag.offset, t - drag.offset + span);
      } else if (drag.kind === 'left') {
        s.setView(Math.min(t, v.end - MIN_VIEW_SPAN), v.end);
      } else {
        s.setView(v.start, Math.max(t, v.start + MIN_VIEW_SPAN));
      }
    };
    const onUp = (e: PointerEvent) => {
      drag = null;
      try {
        wrap.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    };
    const onDbl = () => useView.getState().zoomFull();
    const onWheel = (e: WheelEvent) => {
      const s = useView.getState();
      if (!(s.duration > 0)) return;
      e.preventDefault();
      const r = wrap.getBoundingClientRect();
      const dx = wheelDeltaPx(e.deltaX, e.deltaMode, r.width);
      const dy = wheelDeltaPx(e.deltaY, e.deltaMode, r.width);
      if (e.ctrlKey || e.metaKey) {
        s.zoomBy(wheelZoomFactor(dy || dx), toTime(e.clientX));
        return;
      }
      // Moving the mouse 1 px over the overview scrolls 1 px of the whole song.
      const delta = Math.abs(dx) > Math.abs(dy) ? dx : dy;
      s.scrollBy((delta / r.width) * s.duration);
    };
    wrap.addEventListener('pointerdown', onDown);
    wrap.addEventListener('pointermove', onMove);
    wrap.addEventListener('pointerup', onUp);
    wrap.addEventListener('pointercancel', onUp);
    wrap.addEventListener('dblclick', onDbl);
    wrap.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      offFrame();
      ro?.disconnect();
      wrap.removeEventListener('pointerdown', onDown);
      wrap.removeEventListener('pointermove', onMove);
      wrap.removeEventListener('pointerup', onUp);
      wrap.removeEventListener('pointercancel', onUp);
      wrap.removeEventListener('dblclick', onDbl);
      wrap.removeEventListener('wheel', onWheel);
    };
  }, []);

  return (
    <div ref={wrapRef} className="ot-ed-overview ot-ed-canvas-wrap" title="Overview: drag the window to scroll, its edges to zoom; double-click to show the whole song" data-testid="editor-overview">
      <canvas ref={layer.ref} className="ot-ed-canvas" />
      <div ref={playheadRef} className="ot-ed-overview-playhead" style={{ display: 'none' }} />
    </div>
  );
}
