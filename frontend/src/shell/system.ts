/**
 * Backend system info (GET /api/system): free disk space for the status bar,
 * backend version and tool/model availability for About. Polled while the
 * app runs and refreshed when the backend comes back or the library changes.
 */
import { create } from 'zustand';
import { api } from '../api/client';
import type { SystemInfo } from '../score/types';
import { useLibrary } from '../state/library';
import { errorMessage } from './notify';

interface SystemState {
  info: SystemInfo | null;
  error: string | null;
  updatedAt: number;
}

export const useSystem = create<SystemState>(() => ({ info: null, error: null, updatedAt: 0 }));

let inflight: Promise<void> | null = null;

export function refreshSystem(): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const info = await api.system();
      useSystem.setState({ info, error: null, updatedAt: Date.now() });
    } catch (err) {
      useSystem.setState({ error: errorMessage(err) });
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Start polling; returns a stop function. */
export function startSystemPolling(intervalMs = 60_000): () => void {
  void refreshSystem();
  const timer = setInterval(() => {
    if (useLibrary.getState().backend !== 'offline') void refreshSystem();
  }, intervalMs);
  let debounce: ReturnType<typeof setTimeout> | null = null;
  const unsubscribe = useLibrary.subscribe((s, prev) => {
    const cameBack = s.backend === 'online' && prev.backend !== 'online';
    // Imports and deletions change free space; refresh shortly after.
    const libraryChanged = s.order.length !== prev.order.length;
    if (cameBack || libraryChanged) {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => void refreshSystem(), cameBack ? 0 : 1500);
    }
  });
  return () => {
    clearInterval(timer);
    if (debounce) clearTimeout(debounce);
    unsubscribe();
  };
}
