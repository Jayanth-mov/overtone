/**
 * The Editor's View commands (menus, toolbar, shortcuts and the palette share
 * them through src/shell/commands.ts) and the loop helpers the transport strip
 * uses.
 *
 * Shortcuts (spec §7.4): `=` (also `+`, numpad +) / `-` zoom, `\` zoom out full, `L` loop selection,
 * Shift+D spectral display. Keyboard zoom is anchored at the mouse when it is
 * over the editor, else at the playhead when visible, else at the view centre.
 */
import { engine } from '../audio/engine';
import { commandShortcuts, getCommand, getCommands, registerCommands, runCommand, type Command } from '../shell/commands';
import { selectVisibleRange, useView, type ViewState } from '../state/view';
import { isVisible, ZOOM_STEP } from './coords';
import { installViewSync } from './viewSync';

/** Where the mouse is over the editor's time area (written by the pointer handlers). */
export const pointerState = { inside: false, time: 0 };

/** Anchor for keyboard / button zoom; undefined = view centre. */
export function zoomAnchor(): number | undefined {
  if (pointerState.inside) return pointerState.time;
  const v = selectVisibleRange(useView.getState());
  const t = engine.getTime();
  return isVisible(t, v) ? t : undefined;
}

/** Anchor for the zoom buttons: the playhead if visible, else the centre (the mouse is on the button). */
export function playheadAnchor(): number | undefined {
  const v = selectVisibleRange(useView.getState());
  const t = engine.getTime();
  return isVisible(t, v) ? t : undefined;
}

/** The audio module's transport command that owns looping, when it is registered. */
const TRANSPORT_LOOP = 'transport.toggleLoop';

/**
 * Loop on/off. Turning it on loops the selection, else the previous loop range,
 * else the whole song. While looping, a new selection becomes the loop range
 * (see installEditorCommands). When the audio module registers its own loop
 * command, that one is used so the app has a single loop behaviour.
 */
export function toggleLoop() {
  if (getCommand(TRANSPORT_LOOP)) {
    void runCommand(TRANSPORT_LOOP);
    return;
  }
  const st = engine.getState();
  if (st.loopEnabled) {
    engine.setLoopEnabled(false);
    return;
  }
  const v = useView.getState();
  const range =
    v.selection ??
    (st.loop && st.loop.end > st.loop.start ? st.loop : v.duration > 0 ? { start: 0, end: v.duration } : null);
  if (!range) return;
  engine.setLoop({ start: range.start, end: range.end });
  engine.setLoopEnabled(true);
}

const hasSong = () => useView.getState().duration > 0;
const view = () => useView.getState();
const laneCommand = (lane: keyof ViewState['showLanes'], title: string): Command => ({
  id: `view.lane.${lane}`,
  title,
  category: 'View',
  keywords: ['lane', 'show', 'hide'],
  run: () => view().toggleLane(lane),
  checked: () => view().showLanes[lane],
});

export const EDITOR_COMMANDS: Command[] = [
  {
    id: 'view.zoomIn',
    title: 'Zoom In',
    category: 'View',
    shortcut: '=',
    // "+" is Shift+= on most layouts, and the numpad's + key.
    aliases: ['Plus'],
    enabled: hasSong,
    run: () => view().zoomBy(ZOOM_STEP, zoomAnchor()),
  },
  {
    id: 'view.zoomOut',
    title: 'Zoom Out',
    category: 'View',
    shortcut: '-',
    enabled: hasSong,
    run: () => view().zoomBy(1 / ZOOM_STEP, zoomAnchor()),
  },
  {
    id: 'view.zoomFull',
    title: 'Zoom Out Full',
    category: 'View',
    keywords: ['whole song', 'fit', 'show all'],
    shortcut: '\\',
    enabled: hasSong,
    run: () => view().zoomFull(),
  },
  {
    id: 'view.zoomSelection',
    title: 'Zoom to Selection',
    category: 'View',
    keywords: ['fit selection'],
    enabled: () => hasSong() && view().selection !== null,
    run: () => {
      const sel = view().selection;
      if (sel) view().zoomToRange(sel);
    },
  },
  {
    id: 'view.spectral.toggle',
    title: 'Toggle Spectral Display',
    category: 'View',
    shortcut: 'Shift+D',
    repeat: false,
    keywords: ['spectrogram', 'frequency', 'spectrum'],
    run: () => view().cycleSpectral(),
    checked: () => view().spectral !== 'off',
  },
  {
    id: 'view.spectral.off',
    title: 'Waveform Only',
    category: 'View',
    run: () => view().setSpectral('off'),
    checked: () => view().spectral === 'off',
  },
  {
    id: 'view.spectral.split',
    title: 'Waveform + Spectral Display',
    category: 'View',
    run: () => view().setSpectral('split'),
    checked: () => view().spectral === 'split',
  },
  {
    id: 'view.spectral.only',
    title: 'Spectral Display Only',
    category: 'View',
    run: () => view().setSpectral('only'),
    checked: () => view().spectral === 'only',
  },
  {
    id: 'view.mode.toggle',
    title: 'Toggle Waveform / Multitrack',
    category: 'View',
    keywords: ['stems', 'tracks', 'editor'],
    run: () => view().toggleMode(),
  },
  {
    id: 'view.timeFormat.toggle',
    title: 'Time Display: Bars & Beats',
    category: 'View',
    keywords: ['time format', 'timecode', 'measures'],
    run: () => view().toggleTimeFormat(),
    checked: () => view().timeFormat === 'bars',
  },
  {
    id: 'view.loopSelection',
    title: 'Loop Selection',
    category: 'View',
    shortcut: 'L',
    repeat: false,
    keywords: ['repeat', 'cycle', 'practice'],
    enabled: hasSong,
    run: toggleLoop,
    checked: () => engine.getState().loopEnabled,
  },
  {
    id: 'view.followPlayhead',
    title: 'Follow Playhead',
    category: 'View',
    keywords: ['scroll', 'page', 'cursor'],
    run: () => view().setFollowPlayhead(!view().followPlayhead),
    checked: () => view().followPlayhead,
  },
  {
    id: 'view.snap',
    title: 'Snap Selection to Beats',
    category: 'View',
    keywords: ['grid', 'magnet', 'quantize'],
    run: () => view().setSnap(!view().snap),
    checked: () => view().snap,
  },
  {
    id: 'view.selectAll',
    title: 'Select Entire Song',
    category: 'View',
    enabled: hasSong,
    run: () => view().setSelection({ start: 0, end: view().duration }),
  },
  {
    id: 'view.selectNone',
    title: 'Clear Selection',
    category: 'View',
    enabled: () => view().selection !== null,
    run: () => view().setSelection(null),
  },
  laneCommand('sections', 'Show Sections Lane'),
  laneCommand('chords', 'Show Chords Lane'),
  laneCommand('beats', 'Show Bar/Beat Grid'),
  laneCommand('lyrics', 'Show Lyrics Lane'),
];

let installed: (() => void) | null = null;

/**
 * Register the View commands, keep the loop range following the selection, and
 * keep the view store in step with the selected song (editor/viewSync.ts).
 * Idempotent. A shortcut another module already claims (the audio module binds
 * L to its own loop command) is left to that module so one key never maps to
 * two commands; the View menu entry stays and does the same thing.
 */
export function installEditorCommands(): () => void {
  if (installed) return installed;
  const offSync = installViewSync();
  const taken = new Set(
    getCommands()
      .filter((c) => !c.id.startsWith('view.'))
      .flatMap((c) => commandShortcuts(c).map((k) => k.toLowerCase())),
  );
  const free = (k: string) => !taken.has(k.toLowerCase());
  const cmds = EDITOR_COMMANDS.map((c) => {
    const keys = commandShortcuts(c).filter(free);
    if (keys.length === commandShortcuts(c).length) return c;
    const [shortcut, ...aliases] = keys;
    return { ...c, shortcut, aliases };
  });
  const offCommands = registerCommands(cmds);
  const offLoopFollow = useView.subscribe((s, prev) => {
    // The audio module does the same when its loop command is registered; setLoop is idempotent anyway.
    if (getCommand(TRANSPORT_LOOP)) return;
    if (s.selection && s.selection !== prev.selection && engine.getState().loopEnabled) {
      engine.setLoop({ start: s.selection.start, end: s.selection.end });
    }
  });
  installed = () => {
    offCommands();
    offLoopFollow();
    offSync();
    installed = null;
  };
  return installed;
}
