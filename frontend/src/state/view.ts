/**
 * Editor view state: what part of the song is visible, the selection, display modes.
 * Owner: editor module. The Selection/View panel, Markers panel and others read it.
 *
 * Times are song seconds. Once the editor knows the song's `duration`, every
 * view and selection written here is clamped to [0, duration] (and a view is
 * never shorter than MIN_VIEW_SPAN), so other panels can call `setView`,
 * `setSelection`, `zoomToRange` etc. without doing their own bounds checks.
 *
 * Display preferences (mode, spectral, time format, lanes, follow, snap, split)
 * are remembered per browser in localStorage; the view range and the selection
 * are per song and reset when the song changes.
 */
import { create } from 'zustand';
import { clampView, scrollView, viewForRange, zoomView } from '../editor/coords';

export type EditorMode = 'waveform' | 'multitrack';
export type SpectralMode = 'off' | 'split' | 'only';
export type TimeFormat = 'time' | 'bars';

export interface TimeRange {
  start: number;
  end: number;
}

export interface ViewState {
  mode: EditorMode;
  spectral: SpectralMode;
  timeFormat: TimeFormat;
  /** Visible window in song seconds. end <= 0 means "whole song" until the editor knows the duration. */
  viewStart: number;
  viewEnd: number;
  selection: TimeRange | null;
  followPlayhead: boolean;
  showLanes: { sections: boolean; chords: boolean; beats: boolean; lyrics: boolean };
  /** Duration in seconds of the song shown in the editor; 0 while unknown. */
  duration: number;
  /** Snap selection edges to the beat grid (when the song has one). Hold Alt to bypass. */
  snap: boolean;
  /** Share of the height given to the waveform when the spectral display is split (0.15..0.85). */
  splitRatio: number;

  setMode(mode: EditorMode): void;
  setSpectral(mode: SpectralMode): void;
  setTimeFormat(f: TimeFormat): void;
  setView(start: number, end: number): void;
  setSelection(sel: TimeRange | null): void;
  setFollowPlayhead(on: boolean): void;
  toggleLane(lane: keyof ViewState['showLanes']): void;
  /** Forget the view range and selection (the editor calls this when the song changes). */
  reset(): void;
  /** Set the song duration; clamps the view and selection, and shows the whole song if no view is set. */
  setDuration(seconds: number): void;
  setSnap(on: boolean): void;
  setSplitRatio(ratio: number): void;
  /** Zoom by `factor` (> 1 zooms in) keeping `anchor` (default: view centre) in place. */
  zoomBy(factor: number, anchor?: number): void;
  /** Show the whole song. */
  zoomFull(): void;
  /** Show `range` with a small margin. */
  zoomToRange(range: TimeRange): void;
  /** Scroll the view by `seconds` (negative = left). */
  scrollBy(seconds: number): void;
  /** off -> split -> only -> off. */
  cycleSpectral(): void;
  toggleMode(): void;
  toggleTimeFormat(): void;
}

type Prefs = Pick<ViewState, 'mode' | 'spectral' | 'timeFormat' | 'followPlayhead' | 'showLanes' | 'snap' | 'splitRatio'>;

const PREFS_KEY = 'overtone.view.v1';

const defaults: Prefs = {
  mode: 'waveform',
  spectral: 'split',
  timeFormat: 'time',
  followPlayhead: true,
  showLanes: { sections: true, chords: true, beats: true, lyrics: true },
  snap: true,
  splitRatio: 0.5,
};

function clampRatio(r: number): number {
  return Number.isFinite(r) ? Math.min(0.85, Math.max(0.15, r)) : 0.5;
}

/** Read saved preferences, ignoring anything malformed. */
function loadPrefs(): Partial<Prefs> {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PREFS_KEY) : null;
    if (!raw) return {};
    const p = JSON.parse(raw) as Partial<Prefs>;
    const out: Partial<Prefs> = {};
    if (p.mode === 'waveform' || p.mode === 'multitrack') out.mode = p.mode;
    if (p.spectral === 'off' || p.spectral === 'split' || p.spectral === 'only') out.spectral = p.spectral;
    if (p.timeFormat === 'time' || p.timeFormat === 'bars') out.timeFormat = p.timeFormat;
    if (typeof p.followPlayhead === 'boolean') out.followPlayhead = p.followPlayhead;
    if (typeof p.snap === 'boolean') out.snap = p.snap;
    if (typeof p.splitRatio === 'number') out.splitRatio = clampRatio(p.splitRatio);
    if (p.showLanes && typeof p.showLanes === 'object') {
      const l = p.showLanes;
      out.showLanes = {
        sections: typeof l.sections === 'boolean' ? l.sections : true,
        chords: typeof l.chords === 'boolean' ? l.chords : true,
        beats: typeof l.beats === 'boolean' ? l.beats : true,
        lyrics: typeof l.lyrics === 'boolean' ? l.lyrics : true,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function savePrefs(s: ViewState) {
  try {
    const prefs: Prefs = {
      mode: s.mode,
      spectral: s.spectral,
      timeFormat: s.timeFormat,
      followPlayhead: s.followPlayhead,
      showLanes: s.showLanes,
      snap: s.snap,
      splitRatio: s.splitRatio,
    };
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* storage unavailable (private window, blocked site data) */
  }
}

/** The visible window, resolving an unset view (end <= start) to the whole song. */
export function selectVisibleRange(s: Pick<ViewState, 'viewStart' | 'viewEnd' | 'duration'>): TimeRange {
  if (s.viewEnd > s.viewStart) return { start: s.viewStart, end: s.viewEnd };
  return { start: 0, end: Math.max(0, s.duration) };
}

function sameRange(a: TimeRange | null, b: TimeRange | null): boolean {
  return a === b || (!!a && !!b && a.start === b.start && a.end === b.end);
}

/** Clamp a selection to the song; null when it is empty. */
function cleanSelection(sel: TimeRange | null, duration: number): TimeRange | null {
  if (!sel || !Number.isFinite(sel.start) || !Number.isFinite(sel.end)) return null;
  let start = Math.min(sel.start, sel.end);
  let end = Math.max(sel.start, sel.end);
  start = Math.max(0, start);
  if (duration > 0) end = Math.min(duration, end);
  return end - start > 1e-4 ? { start, end } : null;
}

export const useView = create<ViewState>((set, get) => {
  /** Write a view only when it actually changes (every change redraws the editor). */
  const applyView = (start: number, end: number) => {
    const s = get();
    let next: TimeRange;
    if (s.duration > 0) next = clampView(start, end, s.duration);
    else next = { start: Math.max(0, start), end: Math.max(start, end) };
    if (next.start !== s.viewStart || next.end !== s.viewEnd) set({ viewStart: next.start, viewEnd: next.end });
  };

  return {
    ...defaults,
    ...loadPrefs(),
    viewStart: 0,
    viewEnd: 0,
    selection: null,
    duration: 0,

    setMode: (mode) => set({ mode }),
    setSpectral: (spectral) => set({ spectral }),
    setTimeFormat: (timeFormat) => set({ timeFormat }),
    setView: (start, end) => applyView(start, end),
    setSelection: (selection) => {
      const next = cleanSelection(selection, get().duration);
      if (sameRange(next, get().selection)) return;
      set({ selection: next });
    },
    setFollowPlayhead: (followPlayhead) => set({ followPlayhead }),
    toggleLane: (lane) => set((s) => ({ showLanes: { ...s.showLanes, [lane]: !s.showLanes[lane] } })),
    reset: () => set({ viewStart: 0, viewEnd: 0, selection: null }),

    setDuration: (seconds) => {
      const d = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
      const s = get();
      const patch: Partial<ViewState> = {};
      if (d !== s.duration) patch.duration = d;
      if (d > 0) {
        const v = s.viewEnd > s.viewStart ? clampView(s.viewStart, s.viewEnd, d) : { start: 0, end: d };
        if (v.start !== s.viewStart) patch.viewStart = v.start;
        if (v.end !== s.viewEnd) patch.viewEnd = v.end;
      }
      // Keep the selection object when clamping leaves it as it is: subscribers
      // (loop-follows-selection) treat a new object as a new selection.
      const sel = cleanSelection(s.selection, d);
      if (!sameRange(sel, s.selection)) patch.selection = sel;
      if (Object.keys(patch).length > 0) set(patch);
    },
    setSnap: (snap) => set({ snap }),
    setSplitRatio: (ratio) => set({ splitRatio: clampRatio(ratio) }),

    zoomBy: (factor, anchor) => {
      const s = get();
      const v = selectVisibleRange(s);
      if (!(v.end > v.start)) return;
      const next = zoomView(v, factor, anchor ?? (v.start + v.end) / 2, s.duration);
      applyView(next.start, next.end);
    },
    zoomFull: () => {
      const d = get().duration;
      if (d > 0) applyView(0, d);
    },
    zoomToRange: (range) => {
      const r = cleanSelection(range, get().duration);
      if (!r) return;
      const next = viewForRange(r, get().duration);
      applyView(next.start, next.end);
    },
    scrollBy: (seconds) => {
      const s = get();
      const v = selectVisibleRange(s);
      if (!(v.end > v.start)) return;
      const next = scrollView(v, seconds, s.duration);
      applyView(next.start, next.end);
    },
    cycleSpectral: () =>
      set((s) => ({ spectral: s.spectral === 'off' ? 'split' : s.spectral === 'split' ? 'only' : 'off' })),
    toggleMode: () => set((s) => ({ mode: s.mode === 'waveform' ? 'multitrack' : 'waveform' })),
    toggleTimeFormat: () => set((s) => ({ timeFormat: s.timeFormat === 'time' ? 'bars' : 'time' })),
  };
});

// Remember display preferences whenever one of them changes.
useView.subscribe((s, prev) => {
  if (
    s.mode !== prev.mode ||
    s.spectral !== prev.spectral ||
    s.timeFormat !== prev.timeFormat ||
    s.followPlayhead !== prev.followPlayhead ||
    s.showLanes !== prev.showLanes ||
    s.snap !== prev.snap ||
    s.splitRatio !== prev.splitRatio
  ) {
    savePrefs(s);
  }
});
