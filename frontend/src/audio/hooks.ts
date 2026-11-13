/**
 * React bindings for the audio engine.
 *
 * - `useEngineState(selector, isEqual?)`: re-render when the selected part of
 *   EngineState changes. Selectors may build new objects/arrays: the result is
 *   cached per engine state and compared with `isEqual` (default Object.is;
 *   pass `shallowEqual` for object/array results).
 * - `subscribeFrame(cb)`: one shared requestAnimationFrame loop for everything that
 *   animates with the playhead (canvases, cursors). The callback gets the current
 *   song time. Prefer this over React state for 60 fps visuals.
 * - `usePlayheadTime(fps)`: low-rate React state for text readouts (timecode etc.).
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { engine } from './engine';
import type { EngineState } from './types';

/** Shallow equality for plain objects and arrays (one level deep). */
export function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

export function useEngineState<T>(selector: (s: EngineState) => T, isEqual: (a: T, b: T) => boolean = Object.is): T {
  const selectorRef = useRef(selector);
  const equalRef = useRef(isEqual);
  selectorRef.current = selector;
  equalRef.current = isEqual;
  // Cached per (state, selector): selectors often close over props (e.g. the song a
  // panel shows), so a new selector must be re-run even when the engine state is
  // unchanged. Within one render the selector is the same, so the snapshot is stable.
  const cache = useRef<{ state: EngineState; selector: (s: EngineState) => T; value: T } | null>(null);
  const getSnapshot = useCallback(() => {
    const state = engine.getState();
    const sel = selectorRef.current;
    const c = cache.current;
    if (c && c.state === state && c.selector === sel) return c.value;
    const next = sel(state);
    const value = c && equalRef.current(c.value, next) ? c.value : next;
    cache.current = { state, selector: sel, value };
    return value;
  }, []);
  return useSyncExternalStore(engine.subscribe, getSnapshot, getSnapshot);
}

type FrameCallback = (time: number, now: number) => void;
const frameCallbacks = new Set<FrameCallback>();
let rafId: number | null = null;

function tick(now: number) {
  const t = engine.getTime();
  for (const cb of frameCallbacks) {
    try {
      cb(t, now);
    } catch (err) {
      console.error('frame callback failed', err);
    }
  }
  rafId = frameCallbacks.size > 0 ? requestAnimationFrame(tick) : null;
}

/** Call `cb(songTime, now)` on every animation frame until unsubscribed. */
export function subscribeFrame(cb: FrameCallback): () => void {
  frameCallbacks.add(cb);
  if (rafId === null && typeof requestAnimationFrame !== 'undefined') rafId = requestAnimationFrame(tick);
  return () => {
    frameCallbacks.delete(cb);
    if (frameCallbacks.size === 0 && rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };
}

/** Song time as React state, updated at most `fps` times per second. */
export function usePlayheadTime(fps = 20): number {
  const [time, setTime] = useState(() => engine.getTime());
  useEffect(() => {
    let last = 0;
    const interval = 1000 / fps;
    return subscribeFrame((t, now) => {
      if (now - last >= interval) {
        last = now;
        setTime((prev) => (Math.abs(prev - t) > 1e-4 ? t : prev));
      }
    });
  }, [fps]);
  return time;
}
