/**
 * User-facing song actions with confirmation and feedback toasts. Shared by
 * the File menu commands, the Files panel context menu and the History panel.
 */
import { useLibrary } from '../state/library';
import type { Song, StageName } from '../score/types';
import { confirm } from './dialogs/confirm';
import { EXPORT_FORMATS, exportSong, type ExportFormat } from './exporter';
import { errorMessage, notify } from './notify';
import { STAGE_INFO, isBusy } from './songStatus';
import type { MenuEntry } from './menus/menuStore';

export async function rerunAll(song: Song): Promise<void> {
  const ok = await confirm({
    title: `Re-run the analysis of “${song.title}”?`,
    message:
      'Every stage runs again: stems, beats, chords, melody, lyrics and notes. This takes a few minutes; your quick fixes are kept.',
    confirmLabel: 'Re-run All',
  });
  if (!ok) return;
  try {
    await useLibrary.getState().reprocess(song.id, undefined, true);
    notify({ kind: 'info', title: 'Analysis restarted', message: song.title });
  } catch (err) {
    notify({ kind: 'error', title: "Couldn't restart the analysis", message: errorMessage(err) });
  }
}

export async function rerunStage(song: Song, stage: StageName): Promise<void> {
  try {
    await useLibrary.getState().reprocess(song.id, [stage], true);
    notify({ kind: 'info', title: `Re-running ${STAGE_INFO[stage].label}`, message: song.title });
  } catch (err) {
    notify({ kind: 'error', title: `Couldn't re-run ${STAGE_INFO[stage].label}`, message: errorMessage(err) });
  }
}

export async function cancelProcessing(song: Song): Promise<void> {
  try {
    await useLibrary.getState().cancel(song.id);
    notify({ kind: 'info', title: 'Processing cancelled', message: song.title });
  } catch (err) {
    notify({ kind: 'error', title: "Couldn't cancel processing", message: errorMessage(err) });
  }
}

export async function deleteSong(song: Song): Promise<void> {
  const ok = await confirm({
    title: `Delete “${song.title}”?`,
    message: 'The song, its stems and all analysis are removed from the library. This cannot be undone.',
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await useLibrary.getState().remove(song.id);
    notify({ kind: 'success', title: 'Song deleted', message: song.title });
  } catch (err) {
    notify({ kind: 'error', title: "Couldn't delete the song", message: errorMessage(err) });
  }
}

export async function exportAs(song: Song, format: ExportFormat): Promise<void> {
  try {
    await exportSong(song, format);
  } catch (err) {
    notify({ kind: 'error', title: `${EXPORT_FORMATS[format].label} export failed`, message: errorMessage(err) });
  }
}

/** Context-menu entries for a song (Files panel). */
export function songMenuEntries(song: Song, opts: { onOpen?: () => void } = {}): MenuEntry[] {
  const busy = isBusy(song);
  return [
    { key: 'open', label: 'Open', run: () => (opts.onOpen ? opts.onOpen() : useLibrary.getState().select(song.id)) },
    { type: 'separator', key: 's1' },
    { key: 'rerun', label: 'Re-run Analysis…', disabled: busy, run: () => rerunAll(song) },
    { key: 'cancel', label: 'Cancel Processing', disabled: !busy, run: () => cancelProcessing(song) },
    { type: 'separator', key: 's2' },
    {
      type: 'submenu',
      key: 'export',
      label: 'Export',
      disabled: !song.has_score,
      items: (Object.keys(EXPORT_FORMATS) as ExportFormat[]).map((f) => ({
        key: f,
        label: `${EXPORT_FORMATS[f].label}…`,
        run: () => exportAs(song, f),
      })),
    },
    { type: 'separator', key: 's3' },
    { key: 'delete', label: 'Delete…', danger: true, run: () => deleteSong(song) },
  ];
}
