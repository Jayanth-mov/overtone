/**
 * Commands owned by the shell: import/export/delete, dialogs, editor mode and
 * time display, interpretation (notation key and level), workspaces, panels and
 * the command palette. Registered once at startup by App; other modules
 * register their own (transport, zoom, …).
 */
import { PANELS, type PanelId } from '../panels/registry';
import { LEVELS, TRANSPOSE_LIMIT, useInterpretation, type Level } from '../state/interpretation';
import { selectSelectedScore, selectSelectedSong, useLibrary } from '../state/library';
import { useUi, WORKSPACES } from '../state/ui';
import { useView } from '../state/view';
import { registerCommands, type Command } from './commands';
import { getDockApi, isPanelOpen, useDock } from './dock/dockStore';
import { PANEL_MENU_ORDER } from './menuModel';
import { openImportDialog } from './importer';
import { cancelProcessing, deleteSong, exportAs, rerunAll } from './songActions';
import { isBusy } from './songStatus';

const selected = () => selectSelectedSong(useLibrary.getState());
const interp = () => useInterpretation.getState();

const LEVEL_LABELS: Record<Level, string> = { easy: 'Easy', medium: 'Medium', full: 'Full' };

/** The next arrangement level after `level` (Easy → Medium → Full → Easy). */
export function nextLevel(level: Level): Level {
  return LEVELS[(LEVELS.indexOf(level) + 1) % LEVELS.length];
}

/** Transpose the notation by `semitones` (playback follows while it is linked). */
function transposeNotation(semitones: number) {
  interp().set({ transpose: interp().transpose + semitones });
}

/** The five center-tab panels switched with 1–5 (spec §7.4). */
export const CENTER_TABS: PanelId[] = ['editor', 'mixer', 'sheet', 'chords', 'practice'];

function toggleMaximize() {
  const api = getDockApi();
  if (!api) return;
  if (api.hasMaximizedGroup()) {
    api.exitMaximizedGroup();
    return;
  }
  const panel = api.activePanel;
  if (panel && panel.group.api.location.type === 'grid' && api.groups.length > 1) panel.api.maximize();
}

export function shellCommands(): Command[] {
  const ui = () => useUi.getState();
  const list: Command[] = [
    // ---- File ---------------------------------------------------------------
    {
      id: 'file.import',
      title: 'Import…',
      category: 'File',
      shortcut: 'Mod+I',
      keywords: ['open', 'add', 'upload', 'song', 'audio', 'file'],
      repeat: false,
      // Uploads need the backend; the offline banner explains why this is greyed out.
      enabled: () => useLibrary.getState().backend !== 'offline',
      run: openImportDialog,
    },
    {
      id: 'file.export.midi',
      title: 'Export MIDI',
      category: 'File',
      keywords: ['download', 'mid'],
      enabled: () => !!selected()?.has_score,
      run: () => exportAs(selected()!, 'midi'),
    },
    {
      id: 'file.export.musicxml',
      title: 'Export MusicXML',
      category: 'File',
      keywords: ['download', 'sheet', 'xml', 'notation'],
      enabled: () => !!selected()?.has_score,
      run: () => exportAs(selected()!, 'musicxml'),
    },
    {
      id: 'file.export.chordpro',
      title: 'Export ChordPro',
      category: 'File',
      keywords: ['download', 'chords', 'lyrics', 'text'],
      enabled: () => !!selected()?.has_score,
      run: () => exportAs(selected()!, 'chordpro'),
    },
    {
      id: 'file.export.chordproShown',
      title: 'Export ChordPro As Shown',
      category: 'File',
      keywords: ['download', 'chords', 'lyrics', 'text', 'transposed', 'capo', 'chart'],
      enabled: () => !!selectSelectedScore(useLibrary.getState()),
      // The chart engine is a lazy chunk: load it only when exporting.
      run: async () => (await import('../panels/chords/exportChordPro')).exportChordProAsShown(),
    },
    {
      id: 'file.rerun',
      title: 'Re-run Analysis…',
      category: 'File',
      keywords: ['reprocess', 'analyze', 'again', 'pipeline'],
      enabled: () => !!selected() && !isBusy(selected()),
      run: () => rerunAll(selected()!),
    },
    {
      id: 'file.cancel',
      title: 'Cancel Processing',
      category: 'File',
      keywords: ['stop', 'abort'],
      enabled: () => isBusy(selected()),
      run: () => cancelProcessing(selected()!),
    },
    {
      id: 'file.delete',
      title: 'Delete Song…',
      category: 'File',
      keywords: ['remove', 'trash'],
      enabled: () => !!selected(),
      run: () => deleteSong(selected()!),
    },
    // ---- Edit -----------------------------------------------------------------
    {
      id: 'edit.songProperties',
      title: 'Rename Song…',
      category: 'Edit',
      keywords: ['title', 'artist', 'properties'],
      enabled: () => !!selected(),
      run: () => ui().requestRename(),
    },
    {
      id: 'edit.preferences',
      title: 'Preferences…',
      category: 'Edit',
      shortcut: 'Mod+,',
      keywords: ['settings', 'options', 'quality', 'language'],
      repeat: false,
      run: () => ui().setDialog('preferences', true),
    },
    // ---- View ------------------------------------------------------------------
    {
      id: 'view.mode.waveform',
      title: 'Waveform Editor',
      category: 'View',
      keywords: ['mix', 'single', 'spectral'],
      checked: () => useView.getState().mode === 'waveform',
      run: () => {
        useView.getState().setMode('waveform');
        ui().focusPanel('editor');
      },
    },
    {
      id: 'view.mode.multitrack',
      title: 'Multitrack Editor',
      category: 'View',
      keywords: ['stems', 'tracks'],
      checked: () => useView.getState().mode === 'multitrack',
      run: () => {
        useView.getState().setMode('multitrack');
        ui().focusPanel('editor');
      },
    },
    {
      id: 'view.timeFormat.time',
      title: 'Time Display: Decimal (m:ss.mmm)',
      category: 'View',
      keywords: ['time format', 'seconds', 'minutes'],
      checked: () => useView.getState().timeFormat === 'time',
      run: () => useView.getState().setTimeFormat('time'),
    },
    {
      id: 'view.timeFormat.bars',
      title: 'Time Display: Bars and Beats',
      category: 'View',
      keywords: ['time format', 'measures', 'musical'],
      checked: () => useView.getState().timeFormat === 'bars',
      run: () => useView.getState().setTimeFormat('bars'),
    },
    // ---- Interpretation (View menu) ------------------------------------------------
    {
      id: 'interpretation.transposeUp',
      title: 'Transpose Notation Up',
      category: 'Interpretation',
      // Alt+↑/↓ (no Shift) transposes playback (audio module); with the link on both follow.
      shortcut: 'Alt+Shift+ArrowUp',
      keywords: ['key', 'semitone', 'higher', 'sheet', 'chords', 'pitch'],
      enabled: () => interp().transpose < TRANSPOSE_LIMIT,
      run: () => transposeNotation(1),
    },
    {
      id: 'interpretation.transposeDown',
      title: 'Transpose Notation Down',
      category: 'Interpretation',
      shortcut: 'Alt+Shift+ArrowDown',
      keywords: ['key', 'semitone', 'lower', 'sheet', 'chords', 'pitch'],
      enabled: () => interp().transpose > -TRANSPOSE_LIMIT,
      run: () => transposeNotation(-1),
    },
    {
      id: 'interpretation.level.cycle',
      title: 'Cycle Level (Easy, Medium, Full)',
      category: 'Interpretation',
      shortcut: 'Shift+L',
      repeat: false,
      keywords: ['difficulty', 'simplify', 'easy', 'medium', 'full', 'arrangement'],
      run: () => interp().set({ level: nextLevel(interp().level) }),
    },
    ...LEVELS.map(
      (level): Command => ({
        id: `interpretation.level.${level}`,
        title: `Level: ${LEVEL_LABELS[level]}`,
        category: 'Interpretation',
        keywords: ['difficulty', 'arrangement'],
        checked: () => interp().level === level,
        run: () => interp().set({ level }),
      }),
    ),
    // ---- Window ------------------------------------------------------------------
    ...WORKSPACES.map(
      (w): Command => ({
        id: `window.workspace.${w.id}`,
        title: `Workspace: ${w.label}`,
        category: 'Window',
        keywords: ['layout', w.description],
        checked: () => useUi.getState().workspace === w.id,
        run: () => ui().setWorkspace(w.id),
      }),
    ),
    {
      id: 'window.resetLayout',
      title: 'Reset Workspace Layout',
      category: 'Window',
      keywords: ['restore', 'default', 'panels'],
      run: () => ui().resetLayout('current'),
    },
    {
      id: 'window.resetAllLayouts',
      title: 'Reset All Workspace Layouts',
      category: 'Window',
      keywords: ['restore', 'default', 'panels'],
      run: () => ui().resetLayout('all'),
    },
    {
      id: 'window.maximize',
      title: 'Maximize Panel Group',
      category: 'Window',
      shortcut: '`',
      keywords: ['zoom', 'fullscreen', 'focus', 'restore'],
      repeat: false,
      checked: () => useDock.getState().maximized,
      enabled: () => !!getDockApi(),
      run: toggleMaximize,
    },
    ...PANEL_MENU_ORDER.map((id): Command => {
      const centerIndex = CENTER_TABS.indexOf(id);
      return {
        id: `window.show.${id}`,
        title: `Show ${PANELS[id].title} Panel`,
        category: 'Window',
        shortcut: centerIndex >= 0 ? String(centerIndex + 1) : undefined,
        keywords: ['panel', 'open', 'focus', PANELS[id].title],
        repeat: false,
        checked: () => isPanelOpen(id),
        run: () => ui().focusPanel(id),
      };
    }),
    // ---- Help --------------------------------------------------------------------
    {
      id: 'shell.palette',
      title: 'Command Palette…',
      category: 'Help',
      shortcut: 'Mod+K',
      keywords: ['search', 'find', 'commands', 'actions'],
      repeat: false,
      run: () => ui().setPaletteOpen(!useUi.getState().paletteOpen),
    },
    {
      id: 'help.shortcuts',
      title: 'Keyboard Shortcuts',
      category: 'Help',
      shortcut: '?',
      keywords: ['keys', 'hotkeys', 'bindings'],
      repeat: false,
      run: () => ui().setDialog('shortcuts', true),
    },
    {
      id: 'help.about',
      title: 'About Overtone',
      category: 'Help',
      keywords: ['version', 'licenses', 'credits'],
      run: () => ui().setDialog('about', true),
    },
  ];
  return list;
}

/** Register the shell's commands; returns the unregister function. */
export function registerShellCommands(): () => void {
  return registerCommands(shellCommands());
}
