/**
 * Timeline coordinate math for the Editor: seconds <-> pixels, zoom anchoring,
 * scrolling, clamping and page-style playhead following.
 *
 * Everything here is pure and unit-tested (coords.test.ts). Renderers, pointer
 * handlers, the overview, the scrollbar and the view store all go through these
 * functions so the axes can never disagree.
 */

/** Deepest zoom: the shortest visible span, in seconds. */
export const MIN_VIEW_SPAN = 0.1;
/** Zoom factor of one press of `=` / `-` or a zoom button. */
export const ZOOM_STEP = 1.5;
/** Where a page-style follow puts the playhead, as a fraction of the view width. */
export const FOLLOW_LEAD = 0.02;

export interface TimeView {
  start: number;
  end: number;
}

/** x (css px from the left of the time area) of song time `t`. */
export function timeToX(t: number, view: TimeView, width: number): number {
  const span = view.end - view.start;
  if (!(span > 0) || !(width > 0)) return 0;
  return ((t - view.start) / span) * width;
}

/** Song time at x (css px from the left of the time area). */
export function xToTime(x: number, view: TimeView, width: number): number {
  const span = view.end - view.start;
  if (!(width > 0) || !(span > 0)) return view.start;
  return view.start + (x / width) * span;
}

/** Pixels per second of a view drawn `width` px wide. */
export function pxPerSecond(view: TimeView, width: number): number {
  const span = view.end - view.start;
  return span > 0 && width > 0 ? width / span : 0;
}

/**
 * Make a view valid for a song of `duration` seconds: never shorter than
 * `minSpan` (widened around its centre), never longer than the song, and shifted
 * (not shrunk) back inside [0, duration]. With an unknown duration (<= 0) only
 * negative times are removed.
 */
export function clampView(start: number, end: number, duration: number, minSpan = MIN_VIEW_SPAN): TimeView {
  if (!Number.isFinite(start)) start = 0;
  if (!Number.isFinite(end)) end = start;
  if (!(duration > 0)) {
    const s = Math.max(0, start);
    return { start: s, end: Math.max(s, s + (end - start)) };
  }
  const lo = Math.min(minSpan, duration);
  let span = end - start;
  let s = start;
  if (!(span >= lo)) {
    const centre = (start + end) / 2;
    span = lo;
    s = centre - span / 2;
  }
  if (span >= duration) return { start: 0, end: duration };
  s = Math.min(Math.max(0, s), duration - span);
  return { start: s, end: s + span };
}

/**
 * Zoom by `factor` (> 1 zooms in, < 1 zooms out) keeping `anchor` at the same
 * screen position. An anchor outside the view zooms around the view centre.
 * Zooming stops at `minSpan` and at the whole song; at the song edges the view
 * is shifted back inside, so the anchor may move.
 */
export function zoomView(
  view: TimeView,
  factor: number,
  anchor: number,
  duration: number,
  minSpan = MIN_VIEW_SPAN,
): TimeView {
  const span = view.end - view.start;
  if (!(span > 0) || !(factor > 0) || !Number.isFinite(factor)) return view;
  const a = anchor >= view.start && anchor <= view.end ? anchor : (view.start + view.end) / 2;
  const frac = (a - view.start) / span;
  let newSpan = span / factor;
  const lo = duration > 0 ? Math.min(minSpan, duration) : minSpan;
  if (newSpan < lo) newSpan = lo;
  if (duration > 0 && newSpan > duration) newSpan = duration;
  const start = a - frac * newSpan;
  return clampView(start, start + newSpan, duration, minSpan);
}

/** Scroll by `delta` seconds, keeping the span and staying inside the song. */
export function scrollView(view: TimeView, delta: number, duration: number): TimeView {
  if (!Number.isFinite(delta) || delta === 0) return view;
  return clampView(view.start + delta, view.end + delta, duration);
}

/** A view of the same span that shows `t` at `lead` (fraction of the width) from the left. */
export function pageTo(view: TimeView, t: number, duration: number, lead = FOLLOW_LEAD): TimeView {
  const span = view.end - view.start;
  const start = t - span * lead;
  return clampView(start, start + span, duration);
}

/** A view of the same span centred on `t`. */
export function centreOn(view: TimeView, t: number, duration: number): TimeView {
  const span = view.end - view.start;
  return clampView(t - span / 2, t + span / 2, duration);
}

/** A view showing `range` with a small margin on both sides (zoom to selection). */
export function viewForRange(range: TimeView, duration: number, margin = 0.03): TimeView {
  const span = Math.max(range.end - range.start, MIN_VIEW_SPAN);
  const pad = span * margin;
  return clampView(range.start - pad, range.end + pad, duration);
}

export function isVisible(t: number, view: TimeView): boolean {
  return t >= view.start && t <= view.end;
}

export interface FollowInput {
  /** Song time on this frame and on the previous frame. */
  t: number;
  prevT: number;
  /** Whether the previous frame's playhead lies inside the current view. */
  prevVisible: boolean;
  playing: boolean;
  /** Playback started since the previous frame. */
  started?: boolean;
  view: TimeView;
  duration: number;
}

/**
 * Page-style follow (like a pro audio editor): when the playhead runs off the
 * right edge, jumps (seek, loop wrap) to somewhere off screen, or playback
 * starts while it is off screen, turn the page so it sits near the left edge.
 * A playhead the user has deliberately scrolled or zoomed away from is left
 * alone until it jumps. Returns null when the view should stay.
 */
export function followView(i: FollowInput): TimeView | null {
  const { t, prevT, view } = i;
  const page = () => {
    const next = pageTo(view, t, i.duration);
    return next.start !== view.start || next.end !== view.end ? next : null;
  };
  if (i.started && i.playing && !isVisible(t, view)) return page();
  if (Math.abs(t - prevT) < 1e-6) return null;
  if (isVisible(t, view) && !(i.playing && t >= view.end)) return null;
  const jumped = Math.abs(t - prevT) > 0.25;
  return i.prevVisible || jumped || !i.playing ? page() : null;
}

/**
 * Frame-to-frame state of page-style following: call `step` once per animation
 * frame with the song time and the view on screen; it returns the view to
 * switch to, or null.
 *
 * The playhead's visibility on the previous frame is judged against the view
 * now on screen. So when the view moves under it (the user scrolls or zooms
 * elsewhere, another panel changes the view), a playhead that is now off screen
 * counts as "scrolled away" and is left alone, instead of the view being pulled
 * straight back to it on the next frame.
 */
export class FollowTracker {
  private prevT: number;
  private prevVisible: boolean;
  private prevPlaying: boolean;
  private lastView: TimeView;

  constructor(t: number, view: TimeView, playing = false) {
    this.prevT = t;
    this.lastView = { start: view.start, end: view.end };
    this.prevVisible = isVisible(t, view);
    this.prevPlaying = playing;
  }

  step(t: number, view: TimeView, opts: { enabled: boolean; playing: boolean; duration: number }): TimeView | null {
    if (view.start !== this.lastView.start || view.end !== this.lastView.end) {
      this.prevVisible = isVisible(this.prevT, view);
    }
    let next: TimeView | null = null;
    if (opts.enabled && opts.duration > 0 && view.end > view.start) {
      next = followView({
        t,
        prevT: this.prevT,
        prevVisible: this.prevVisible,
        playing: opts.playing,
        started: opts.playing && !this.prevPlaying,
        view,
        duration: opts.duration,
      });
    }
    const shown = next ?? view;
    this.prevT = t;
    this.prevPlaying = opts.playing;
    this.lastView = { start: shown.start, end: shown.end };
    this.prevVisible = isVisible(t, shown);
    return next;
  }

  /** Record the view actually applied after `step` returned one (the store may clamp it). */
  applied(view: TimeView) {
    this.lastView = { start: view.start, end: view.end };
    this.prevVisible = isVisible(this.prevT, view);
  }
}

/**
 * Snap `t` to the nearest candidate time (sorted ascending) when it lies within
 * `thresholdSeconds`; otherwise return `t` unchanged.
 */
export function snapToNearest(t: number, sorted: ArrayLike<number>, thresholdSeconds: number): number {
  const n = sorted.length;
  if (n === 0 || !(thresholdSeconds > 0)) return t;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  let best = sorted[lo];
  if (lo > 0 && Math.abs(sorted[lo - 1] - t) < Math.abs(best - t)) best = sorted[lo - 1];
  return Math.abs(best - t) <= thresholdSeconds ? best : t;
}

/** Normalise a wheel delta to pixels (line and page modes vary by device and browser). */
export function wheelDeltaPx(delta: number, deltaMode: number, pageSize: number): number {
  if (deltaMode === 1) return delta * 16; // DOM_DELTA_LINE
  if (deltaMode === 2) return delta * pageSize; // DOM_DELTA_PAGE
  return delta;
}

/** Zoom factor for a Ctrl/⌘ + wheel (or trackpad pinch) delta in pixels. Clamped per event. */
export function wheelZoomFactor(deltaPx: number): number {
  const f = Math.exp(-deltaPx * 0.006);
  return Math.min(2, Math.max(0.5, f));
}
