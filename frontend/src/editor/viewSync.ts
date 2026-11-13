/**
 * Keeps the view store (state/view.ts) in step with the selected song, whether
 * or not the Editor panel is open: other panels read the selection, the view
 * and the duration from it (Selection/View, Playback loop, transport loop), so
 * a song change must drop the old song's selection and view, and the duration
 * must be the new song's.
 *
 * The Editor panel refines the duration further while it is mounted (from the
 * engine or the peaks when the song record does not know it yet).
 */
import type { Song } from '../score/types';
import { useLibrary, type LibraryState } from '../state/library';
import { useView } from '../state/view';

/** The song's duration once its audio is prepared (ingest done), else null. */
export function knownDuration(song: Song | null | undefined): number | null {
  if (!song || song.stages?.ingest?.status !== 'done') return null;
  return Number.isFinite(song.duration_s) && song.duration_s > 0 ? song.duration_s : null;
}

let stop: (() => void) | null = null;

/**
 * Start following the library's selection; idempotent (the app installs it at
 * startup, the editor's commands again). Returns a stop function.
 */
export function installViewSync(): () => void {
  if (stop) return stop;
  let lastId: string | null | undefined = useLibrary.getState().selectedId;
  const sync = (s: LibraryState) => {
    const song = s.selectedId ? (s.songs[s.selectedId] ?? null) : null;
    const view = useView.getState();
    if (s.selectedId !== lastId) {
      lastId = s.selectedId;
      view.reset();
      view.setDuration(knownDuration(song) ?? 0);
      return;
    }
    // Same song: adopt its duration once ingest has measured it (never clear it here,
    // so a duration the Editor took from the engine is not undone by other updates).
    const d = knownDuration(song);
    if (d !== null && d !== view.duration) view.setDuration(d);
  };
  const off = useLibrary.subscribe(sync);
  // A song already selected when we start: take its duration now.
  sync(useLibrary.getState());
  const mine = () => {
    off();
    if (stop === mine) stop = null;
  };
  stop = mine;
  return mine;
}
