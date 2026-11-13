/**
 * Mouse, pen and trackpad interaction with the Editor's time area.
 *
 * - Ruler: click or drag to seek (scrub).
 * - Lanes / waveform / spectral / clips:
 *     click            seek and clear the selection
 *     drag             select (edges snap to beats when snapping is on; Alt bypasses)
 *     drag an edge     resize the selection
 *     Shift+click/drag extend the selection (from the playhead when there is none)
 *     double-click     select the section / chord / lyric under the cursor
 *                      (lane-specific; in the waveform: section, else chord, else bar)
 * - Wheel / trackpad: scroll horizontally; ⌘/Ctrl+wheel and pinch zoom at the cursor.
 *   In multitrack mode a vertical wheel over the tracks scrolls them when they overflow.
 * - Dragging a selection past either edge auto-scrolls the view.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { engine } from '../audio/engine';
import { selectVisibleRange, useView } from '../state/view';
import { pointerState } from './commands';
import { dragState } from './follow';
import { pxPerSecond, snapToNearest, timeToX, wheelDeltaPx, wheelZoomFactor, xToTime } from './coords';
import { regionAt, spanForDoubleClick, type HeaderLayout, type HeaderRegion } from './lanes';
import { barSpanAt, type EditorScoreData } from './scoreData';

export interface TimelinePointerOptions {
  /** Element receiving the events (covers ruler, lanes and body); pass the element, not a ref, so a remount re-binds. */
  root: HTMLElement | null;
  /** Element whose left edge and width define the time axis (the ruler). Its top is the header top. */
  axis: RefObject<HTMLElement | null>;
  layout: () => HeaderLayout;
  scoreData: () => EditorScoreData | null;
  /** The multitrack body scroller, when there is one. */
  verticalScroller?: () => HTMLElement | null;
  enabled: boolean;
}

type Drag =
  | { kind: 'scrub' }
  | { kind: 'pending'; anchor: number; rawT: number; startX: number }
  | { kind: 'select'; anchor: number };

const EDGE_PX = 5;
const SNAP_PX = 8;
const DRAG_THRESHOLD_PX = 3;

export function useTimelinePointer(opts: TimelinePointerOptions) {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    const root = opts.root;
    if (!root) return;
    let drag: Drag | null = null;
    let lastMove: PointerEvent | null = null;
    let autoRaf = 0;

    const view = () => selectVisibleRange(useView.getState());
    const axisRect = () => optsRef.current.axis.current?.getBoundingClientRect() ?? null;
    const duration = () => useView.getState().duration;
    const clampT = (t: number) => {
      const d = duration();
      return Math.max(0, d > 0 ? Math.min(d, t) : t);
    };
    const timeAt = (clientX: number, rect: DOMRect) => xToTime(clientX - rect.left, view(), rect.width);
    const region = (e: MouseEvent, rect: DOMRect): HeaderRegion => regionAt(optsRef.current.layout(), e.clientY - rect.top);

    const snap = (t: number, e: MouseEvent, rect: DOMRect) => {
      const data = optsRef.current.scoreData();
      if (!useView.getState().snap || e.altKey || !data || data.grid.times.length === 0) return t;
      const pps = pxPerSecond(view(), rect.width);
      return pps > 0 ? snapToNearest(t, data.grid.times, SNAP_PX / pps) : t;
    };

    const setCursor = (c: string) => {
      if (root.style.cursor !== c) root.style.cursor = c;
    };

    const hoverCursor = (e: PointerEvent, rect: DOMRect) => {
      const x = e.clientX - rect.left;
      if (x < 0 || x > rect.width) return setCursor('');
      if (region(e, rect) === 'ruler') return setCursor('pointer');
      const sel = useView.getState().selection;
      if (sel) {
        const v = view();
        if (
          Math.abs(x - timeToX(sel.start, v, rect.width)) <= EDGE_PX ||
          Math.abs(x - timeToX(sel.end, v, rect.width)) <= EDGE_PX
        ) {
          return setCursor('ew-resize');
        }
      }
      setCursor('text');
    };

    const updateSelection = (e: PointerEvent, rect: DOMRect) => {
      if (!drag || drag.kind !== 'select') return;
      const x = Math.min(Math.max(e.clientX - rect.left, 0), rect.width);
      const t = clampT(snap(xToTime(x, view(), rect.width), e, rect));
      const a = drag.anchor;
      useView.getState().setSelection({ start: Math.min(a, t), end: Math.max(a, t) });
    };

    const stopAutoScroll = () => {
      if (autoRaf) cancelAnimationFrame(autoRaf);
      autoRaf = 0;
    };

    // While a selection drag is past an edge, keep scrolling (even if the mouse stays still).
    const autoScrollStep = () => {
      autoRaf = 0;
      const rect = axisRect();
      if (!drag || drag.kind !== 'select' || !lastMove || !rect) return;
      const x = lastMove.clientX - rect.left;
      const over = x < 0 ? x : x > rect.width ? x - rect.width : 0;
      if (over === 0) return;
      const v = view();
      const span = v.end - v.start;
      const speed = Math.min(1, Math.abs(over) / 80) * 0.04; // up to 4 % of the view per frame
      useView.getState().scrollBy(Math.sign(over) * span * Math.max(0.004, speed));
      updateSelection(lastMove, rect);
      autoRaf = requestAnimationFrame(autoScrollStep);
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || !optsRef.current.enabled) return;
      if (e.target instanceof Element && e.target.closest('[data-timeline-ignore]')) return;
      const rect = axisRect();
      if (!rect || rect.width <= 0) return;
      const x = e.clientX - rect.left;
      if (x < 0 || x > rect.width) return;
      e.preventDefault();
      try {
        root.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic events have no active pointer */
      }
      const t = clampT(timeAt(e.clientX, rect));
      dragState.active = true;
      if (region(e, rect) === 'ruler') {
        drag = { kind: 'scrub' };
        engine.seek(t);
        return;
      }
      const vs = useView.getState();
      const sel = vs.selection;
      if (sel) {
        const v = view();
        const ds = Math.abs(x - timeToX(sel.start, v, rect.width));
        const de = Math.abs(x - timeToX(sel.end, v, rect.width));
        if (Math.min(ds, de) <= EDGE_PX) {
          drag = { kind: 'select', anchor: ds <= de ? sel.end : sel.start };
          return;
        }
      }
      if (e.shiftKey) {
        // Extend: move the selection edge nearest the click, or select from the playhead.
        const anchor = sel ? (t < (sel.start + sel.end) / 2 ? sel.end : sel.start) : clampT(engine.getTime());
        drag = { kind: 'select', anchor };
        updateSelection(e, rect);
        return;
      }
      drag = { kind: 'pending', anchor: clampT(snap(t, e, rect)), rawT: t, startX: e.clientX };
    };

    const onPointerMove = (e: PointerEvent) => {
      const rect = axisRect();
      if (!rect) return;
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      pointerState.inside = x >= 0 && x <= rect.width && y >= 0 && e.target instanceof Node && root.contains(e.target);
      pointerState.time = clampT(xToTime(Math.min(Math.max(x, 0), rect.width), view(), rect.width));
      if (!drag) {
        hoverCursor(e, rect);
        return;
      }
      if (drag.kind === 'scrub') {
        engine.seek(clampT(xToTime(Math.min(Math.max(x, 0), rect.width), view(), rect.width)));
        return;
      }
      if (drag.kind === 'pending') {
        if (Math.abs(e.clientX - drag.startX) < DRAG_THRESHOLD_PX) return;
        drag = { kind: 'select', anchor: drag.anchor };
        setCursor('text');
      }
      lastMove = e;
      updateSelection(e, rect);
      if ((x < 0 || x > rect.width) && !autoRaf) autoRaf = requestAnimationFrame(autoScrollStep);
    };

    const finish = (e: PointerEvent, cancelled: boolean) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      lastMove = null;
      dragState.active = false;
      stopAutoScroll();
      try {
        if (root.hasPointerCapture(e.pointerId)) root.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      if (cancelled) return;
      if (d.kind === 'pending') {
        engine.seek(d.rawT);
        useView.getState().setSelection(null);
      } else if (d.kind === 'select') {
        const sel = useView.getState().selection;
        // Like a pro editor: a new selection moves the playhead to its start (unless playing).
        if (sel && !engine.isPlaying()) engine.seek(sel.start);
      }
    };
    const onPointerUp = (e: PointerEvent) => finish(e, false);
    const onPointerCancel = (e: PointerEvent) => finish(e, true);

    const onPointerLeave = () => {
      if (!drag) pointerState.inside = false;
    };

    const onDoubleClick = (e: MouseEvent) => {
      if (!optsRef.current.enabled) return;
      if (e.target instanceof Element && e.target.closest('[data-timeline-ignore]')) return;
      const rect = axisRect();
      if (!rect) return;
      const x = e.clientX - rect.left;
      if (x < 0 || x > rect.width) return;
      const reg = region(e, rect);
      if (reg === 'ruler') return;
      const t = clampT(timeAt(e.clientX, rect));
      const data = optsRef.current.scoreData();
      const span = data
        ? spanForDoubleClick(reg, t, { ...data, barAt: (tt) => barSpanAt(data.bars, tt) })
        : null;
      const range = span ?? view();
      useView.getState().setSelection(range);
      if (!engine.isPlaying()) engine.seek(range.start);
    };

    const onWheel = (e: WheelEvent) => {
      if (!optsRef.current.enabled) return;
      const rect = axisRect();
      if (!rect || rect.width <= 0) return;
      const x = e.clientX - rect.left;
      const dx = wheelDeltaPx(e.deltaX, e.deltaMode, rect.width);
      const dy = wheelDeltaPx(e.deltaY, e.deltaMode, rect.height || 400);
      if (e.ctrlKey || e.metaKey) {
        // Always ours: left alone, a trackpad pinch (sent as Ctrl+wheel) zooms the whole page.
        // Over the dB/Hz scale or the track headers, zoom at the nearest edge of the time axis.
        e.preventDefault();
        const xc = Math.min(Math.max(x, 0), rect.width);
        useView.getState().zoomBy(wheelZoomFactor(dy !== 0 ? dy : dx), clampT(xToTime(xc, view(), rect.width)));
        return;
      }
      const scroller = optsRef.current.verticalScroller?.() ?? null;
      const overScroller = !!scroller && e.target instanceof Node && scroller.contains(e.target);
      const canScrollV = overScroller && scroller!.scrollHeight > scroller!.clientHeight + 1;
      let horiz = dx;
      if (e.shiftKey && dx === 0) horiz = dy;
      else if (Math.abs(dy) > Math.abs(dx)) {
        if (canScrollV) return; // let the track list scroll vertically
        horiz = dy;
      }
      if (horiz === 0) return;
      e.preventDefault();
      const v = view();
      useView.getState().scrollBy((horiz / rect.width) * (v.end - v.start));
    };

    root.addEventListener('pointerdown', onPointerDown);
    root.addEventListener('pointermove', onPointerMove);
    root.addEventListener('pointerup', onPointerUp);
    root.addEventListener('pointercancel', onPointerCancel);
    root.addEventListener('pointerleave', onPointerLeave);
    root.addEventListener('dblclick', onDoubleClick);
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      stopAutoScroll();
      dragState.active = false;
      root.removeEventListener('pointerdown', onPointerDown);
      root.removeEventListener('pointermove', onPointerMove);
      root.removeEventListener('pointerup', onPointerUp);
      root.removeEventListener('pointercancel', onPointerCancel);
      root.removeEventListener('pointerleave', onPointerLeave);
      root.removeEventListener('dblclick', onDoubleClick);
      root.removeEventListener('wheel', onWheel);
      pointerState.inside = false;
    };
  }, [opts.root]);
}
