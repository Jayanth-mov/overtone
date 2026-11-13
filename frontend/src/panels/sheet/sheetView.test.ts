/** RedrawWhenShown: a Sheet rendered while it was a background tab (0 px wide) draws once it is shown. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedrawWhenShown } from './sheetView';

let width = 0;
let redraw: ReturnType<typeof vi.fn<() => void>>;
let watch: RedrawWhenShown;

beforeEach(() => {
  vi.useFakeTimers();
  width = 0;
  redraw = vi.fn<() => void>();
  watch = new RedrawWhenShown({ width: () => width, redraw, delayMs: 50 });
});

afterEach(() => {
  watch.dispose();
  vi.useRealTimers();
});

/** The container gets a size (as the ResizeObserver reports it). */
function resize(w: number) {
  width = w;
  watch.resized();
}

describe('RedrawWhenShown', () => {
  it('redraws a render skipped while hidden when the container is shown', () => {
    watch.requested(); // the score arrived while the tab was in the background
    vi.advanceTimersByTime(500);
    expect(redraw).not.toHaveBeenCalled();
    resize(800); // the tab is shown
    expect(redraw).not.toHaveBeenCalled(); // alphaTab's own resize handling gets the first go
    vi.advanceTimersByTime(50);
    expect(redraw).toHaveBeenCalledTimes(1);
  });

  it('does nothing when alphaTab drew by itself meanwhile', () => {
    watch.requested();
    resize(800);
    watch.started();
    vi.advanceTimersByTime(200);
    expect(redraw).not.toHaveBeenCalled();
  });

  it('does nothing when no render is owed (shown again after drawing)', () => {
    resize(800);
    watch.requested();
    watch.started();
    resize(0); // back to the background
    resize(800);
    vi.advanceTimersByTime(200);
    expect(redraw).not.toHaveBeenCalled();
  });

  it('redraws a rebuild that happened while hidden again', () => {
    resize(800);
    watch.requested();
    watch.started(); // first drawing, visible
    resize(0); // hidden
    watch.requested(); // the score was rebuilt (or the zoom changed) in the background
    resize(640);
    vi.advanceTimersByTime(50);
    expect(redraw).toHaveBeenCalledTimes(1);
  });

  it('only reacts to the container going from no width to some width', () => {
    resize(800);
    watch.requested(); // a render in flight at a real width
    resize(700); // a plain resize: alphaTab handles it
    vi.advanceTimersByTime(200);
    expect(redraw).not.toHaveBeenCalled();
  });

  it('does not redraw when the container was hidden again before the delay', () => {
    watch.requested();
    resize(800);
    resize(0);
    vi.advanceTimersByTime(200);
    expect(redraw).not.toHaveBeenCalled();
  });

  it('stops after dispose', () => {
    watch.requested();
    resize(800);
    watch.dispose();
    vi.advanceTimersByTime(200);
    expect(redraw).not.toHaveBeenCalled();
  });
});
