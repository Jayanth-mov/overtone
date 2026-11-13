/**
 * Transport commands for the shell's command registry (menus, shortcuts,
 * palette). Registered once, automatically, when the engine module loads.
 *
 * Shortcuts: Space play/pause · Home/End · ←/→ nudge 1 s (Shift: 5 s) · L loop ·
 * [ / ] speed −/+5 % · ⌥↑/⌥↓ transpose · K metronome · G guide tone.
 *
 * Loop follows the editor selection (spec §7.3 "loop a selection"): turning
 * the loop on uses the current selection, and while it is on a new selection
 * moves the loop.
 */
import { registerCommands, type Command } from '../shell/commands';
import { useView } from '../state/view';
import { MAX_SPEED, MAX_TRANSPOSE, MIN_SPEED, MIN_TRANSPOSE, type AudioEngine } from './types';
import { MIN_LOOP_S } from './clock';

export const NUDGE_S = 1;
export const NUDGE_LARGE_S = 5;
export const SPEED_STEP = 0.05;

/** Next speed preset step (snaps to multiples of 5 %). */
export function stepSpeed(speed: number, dir: 1 | -1): number {
  const steps = Math.round(speed / SPEED_STEP + dir * (1 - 1e-6));
  return Math.min(MAX_SPEED, Math.max(MIN_SPEED, Math.round(steps * SPEED_STEP * 1000) / 1000));
}

/** Turn looping on (from the selection when there is one) or off. */
export function toggleLoop(engine: AudioEngine): void {
  const st = engine.getState();
  if (st.loopEnabled) {
    engine.setLoopEnabled(false);
    return;
  }
  const sel = useView.getState().selection;
  if (sel && sel.end - sel.start >= MIN_LOOP_S) engine.setLoop({ start: sel.start, end: sel.end });
  else if (!st.loop && st.duration > 0) engine.setLoop({ start: 0, end: st.duration });
  engine.setLoopEnabled(true);
}

let unregister: (() => void) | null = null;

export function registerTransportCommands(engine: AudioEngine): () => void {
  if (unregister) return unregister;
  const st = () => engine.getState();
  const loaded = () => st().loaded;
  const nudge = (d: number) => engine.seek(Math.max(0, engine.getTime() + d));
  const cmds: Command[] = [
    {
      id: 'transport.playPause',
      title: 'Play/Pause',
      category: 'Transport',
      shortcut: 'Space',
      run: () => engine.toggle(),
      enabled: loaded,
      checked: () => st().playing,
    },
    { id: 'transport.stop', title: 'Stop', category: 'Transport', run: () => engine.stop(), enabled: loaded },
    { id: 'transport.goToStart', title: 'Go to Start', category: 'Transport', shortcut: 'Home', run: () => engine.seek(0), enabled: loaded },
    {
      id: 'transport.goToEnd',
      title: 'Go to End',
      category: 'Transport',
      shortcut: 'End',
      run: () => engine.seek(st().duration),
      enabled: loaded,
    },
    { id: 'transport.nudgeBack', title: 'Nudge Back 1 s', category: 'Transport', shortcut: 'ArrowLeft', run: () => nudge(-NUDGE_S), enabled: loaded },
    { id: 'transport.nudgeForward', title: 'Nudge Forward 1 s', category: 'Transport', shortcut: 'ArrowRight', run: () => nudge(NUDGE_S), enabled: loaded },
    {
      id: 'transport.nudgeBackLarge',
      title: 'Nudge Back 5 s',
      category: 'Transport',
      shortcut: 'Shift+ArrowLeft',
      run: () => nudge(-NUDGE_LARGE_S),
      enabled: loaded,
    },
    {
      id: 'transport.nudgeForwardLarge',
      title: 'Nudge Forward 5 s',
      category: 'Transport',
      shortcut: 'Shift+ArrowRight',
      run: () => nudge(NUDGE_LARGE_S),
      enabled: loaded,
    },
    {
      id: 'transport.toggleLoop',
      title: 'Loop Playback',
      category: 'Transport',
      shortcut: 'L',
      run: () => toggleLoop(engine),
      enabled: loaded,
      checked: () => st().loopEnabled,
    },
    {
      id: 'transport.speedUp',
      title: 'Speed Up (+5 %)',
      category: 'Transport',
      shortcut: ']',
      run: () => engine.setSpeed(stepSpeed(st().speed, 1)),
      enabled: () => st().speed < MAX_SPEED,
    },
    {
      id: 'transport.speedDown',
      title: 'Slow Down (−5 %)',
      category: 'Transport',
      shortcut: '[',
      run: () => engine.setSpeed(stepSpeed(st().speed, -1)),
      enabled: () => st().speed > MIN_SPEED,
    },
    {
      id: 'transport.speedReset',
      title: 'Normal Speed (100 %)',
      category: 'Transport',
      run: () => engine.setSpeed(1),
      enabled: () => st().speed !== 1,
    },
    {
      id: 'transport.transposeUp',
      title: 'Transpose Up a Semitone',
      category: 'Transport',
      shortcut: 'Alt+ArrowUp',
      run: () => engine.setTranspose(st().transpose + 1),
      enabled: () => st().transpose < MAX_TRANSPOSE,
    },
    {
      id: 'transport.transposeDown',
      title: 'Transpose Down a Semitone',
      category: 'Transport',
      shortcut: 'Alt+ArrowDown',
      run: () => engine.setTranspose(st().transpose - 1),
      enabled: () => st().transpose > MIN_TRANSPOSE,
    },
    {
      id: 'transport.toggleMetronome',
      title: 'Metronome',
      category: 'Transport',
      shortcut: 'K',
      run: () => engine.setMetronome({ enabled: !st().metronome.enabled }),
      checked: () => st().metronome.enabled,
    },
    {
      id: 'transport.toggleGuide',
      title: 'Guide Tone',
      category: 'Transport',
      shortcut: 'G',
      run: () => engine.setGuide({ enabled: !st().guide.enabled }),
      checked: () => st().guide.enabled,
    },
  ];
  const off = registerCommands(cmds);
  // While looping, a new selection in the editor moves the loop.
  const unsubView = useView.subscribe((v, prev) => {
    if (v.selection === prev.selection || !v.selection) return;
    if (!engine.getState().loopEnabled) return;
    if (v.selection.end - v.selection.start >= MIN_LOOP_S) engine.setLoop({ start: v.selection.start, end: v.selection.end });
  });
  unregister = () => {
    off();
    unsubView();
    unregister = null;
  };
  return unregister;
}
