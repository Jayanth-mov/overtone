import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MIN_VIEW_SPAN } from './coords';
import { selectVisibleRange, useView } from '../state/view';

beforeEach(() => {
  useView.setState({ viewStart: 0, viewEnd: 0, selection: null, duration: 0, spectral: 'split', mode: 'waveform', timeFormat: 'time' });
});

describe('view window', () => {
  it('shows the whole song once the duration is known', () => {
    expect(selectVisibleRange(useView.getState())).toEqual({ start: 0, end: 0 });
    useView.getState().setDuration(180);
    const s = useView.getState();
    expect(s.duration).toBe(180);
    expect([s.viewStart, s.viewEnd]).toEqual([0, 180]);
    expect(selectVisibleRange(s)).toEqual({ start: 0, end: 180 });
  });

  it('clamps views to the song and to the minimum span', () => {
    const s = useView.getState();
    s.setDuration(100);
    s.setView(90, 120);
    expect([useView.getState().viewStart, useView.getState().viewEnd]).toEqual([70, 100]);
    s.setView(50, 50);
    const v = useView.getState();
    expect(v.viewEnd - v.viewStart).toBeCloseTo(MIN_VIEW_SPAN, 9);
  });

  it('accepts any view before the duration is known (the original contract)', () => {
    useView.getState().setView(-5, 20);
    expect([useView.getState().viewStart, useView.getState().viewEnd]).toEqual([0, 20]);
  });

  it('does not notify subscribers when nothing changed', () => {
    useView.getState().setDuration(100);
    useView.getState().setView(10, 20);
    const fn = vi.fn();
    const off = useView.subscribe(fn);
    useView.getState().setView(10, 20);
    useView.getState().setSelection(null);
    off();
    expect(fn).not.toHaveBeenCalled();
  });

  it('setDuration is silent when nothing changes and keeps the selection object', () => {
    const s = useView.getState();
    s.setDuration(100);
    s.setView(10, 20);
    s.setSelection({ start: 30, end: 40 });
    const sel = useView.getState().selection;
    const fn = vi.fn();
    const off = useView.subscribe(fn);
    s.setDuration(100);
    expect(fn).not.toHaveBeenCalled();
    // A longer song: the duration changes, but the selection is still the same selection
    // (loop-follows-selection listeners must not see a "new" one).
    s.setDuration(120);
    off();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(useView.getState().selection).toBe(sel);
    expect(useView.getState().duration).toBe(120);
  });

  it('re-clamps the view and selection when the duration shrinks', () => {
    const s = useView.getState();
    s.setDuration(200);
    s.setView(150, 190);
    s.setSelection({ start: 120, end: 180 });
    s.setDuration(160);
    const v = useView.getState();
    expect([v.viewStart, v.viewEnd]).toEqual([120, 160]);
    expect(v.selection).toEqual({ start: 120, end: 160 });
  });

  it('reset forgets the view and selection but keeps the duration', () => {
    const s = useView.getState();
    s.setDuration(100);
    s.setView(10, 20);
    s.setSelection({ start: 1, end: 2 });
    s.reset();
    const v = useView.getState();
    expect([v.viewStart, v.viewEnd, v.selection, v.duration]).toEqual([0, 0, null, 100]);
    expect(selectVisibleRange(v)).toEqual({ start: 0, end: 100 });
  });
});

describe('zoom and scroll actions', () => {
  beforeEach(() => useView.getState().setDuration(100));

  it('zoomBy keeps the anchor in place', () => {
    useView.getState().zoomBy(4, 20);
    const v = useView.getState();
    expect(v.viewEnd - v.viewStart).toBeCloseTo(25, 9);
    expect((20 - v.viewStart) / (v.viewEnd - v.viewStart)).toBeCloseTo(0.2, 9);
  });

  it('zoomBy without an anchor zooms around the centre', () => {
    useView.getState().setView(40, 60);
    useView.getState().zoomBy(2);
    expect([useView.getState().viewStart, useView.getState().viewEnd]).toEqual([45, 55]);
  });

  it('zoomFull, zoomToRange and scrollBy', () => {
    const s = useView.getState();
    s.zoomToRange({ start: 30, end: 40 });
    let v = useView.getState();
    expect(v.viewStart).toBeCloseTo(29.7, 9);
    expect(v.viewEnd).toBeCloseTo(40.3, 9);
    s.scrollBy(10);
    v = useView.getState();
    expect(v.viewStart).toBeCloseTo(39.7, 9);
    s.scrollBy(-1000);
    expect(useView.getState().viewStart).toBe(0);
    s.zoomFull();
    expect([useView.getState().viewStart, useView.getState().viewEnd]).toEqual([0, 100]);
  });
});

describe('selection', () => {
  it('orders, clamps and drops empty selections', () => {
    const s = useView.getState();
    s.setDuration(100);
    s.setSelection({ start: 50, end: 40 });
    expect(useView.getState().selection).toEqual({ start: 40, end: 50 });
    s.setSelection({ start: -5, end: 500 });
    expect(useView.getState().selection).toEqual({ start: 0, end: 100 });
    s.setSelection({ start: 10, end: 10 });
    expect(useView.getState().selection).toBeNull();
    s.setSelection({ start: Number.NaN, end: 3 });
    expect(useView.getState().selection).toBeNull();
  });
});

describe('display modes', () => {
  it('cycles the spectral display off -> split -> only -> off', () => {
    const s = useView.getState();
    s.setSpectral('off');
    s.cycleSpectral();
    expect(useView.getState().spectral).toBe('split');
    s.cycleSpectral();
    expect(useView.getState().spectral).toBe('only');
    s.cycleSpectral();
    expect(useView.getState().spectral).toBe('off');
  });

  it('toggles mode and time format, clamps the split ratio', () => {
    const s = useView.getState();
    s.toggleMode();
    expect(useView.getState().mode).toBe('multitrack');
    s.toggleTimeFormat();
    expect(useView.getState().timeFormat).toBe('bars');
    s.setSplitRatio(2);
    expect(useView.getState().splitRatio).toBe(0.85);
    s.setSplitRatio(Number.NaN);
    expect(useView.getState().splitRatio).toBe(0.5);
  });
});

describe('preferences', () => {
  it('saves display preferences and restores them on load, ignoring bad values', async () => {
    useView.getState().setMode('multitrack');
    useView.getState().setSnap(false);
    useView.getState().toggleLane('lyrics');
    const saved = JSON.parse(localStorage.getItem('overtone.view.v1')!);
    expect(saved.mode).toBe('multitrack');
    expect(saved.snap).toBe(false);
    expect(saved.showLanes.lyrics).toBe(false);
    expect(saved.viewStart).toBeUndefined();

    localStorage.setItem(
      'overtone.view.v1',
      JSON.stringify({ ...saved, spectral: 'sideways', timeFormat: 'bars', splitRatio: 7 }),
    );
    vi.resetModules();
    const fresh = await import('../state/view');
    const st = fresh.useView.getState();
    expect(st.mode).toBe('multitrack');
    expect(st.snap).toBe(false);
    expect(st.spectral).toBe('split'); // invalid -> default
    expect(st.timeFormat).toBe('bars');
    expect(st.splitRatio).toBe(0.85);
    expect(st.showLanes).toEqual({ sections: true, chords: true, beats: true, lyrics: false });
    localStorage.removeItem('overtone.view.v1');
  });

  it('survives corrupt storage', async () => {
    localStorage.setItem('overtone.view.v1', '{not json');
    vi.resetModules();
    const fresh = await import('../state/view');
    expect(fresh.useView.getState().mode).toBe('waveform');
    localStorage.removeItem('overtone.view.v1');
  });
});
