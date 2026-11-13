/** The shell's own commands: interpretation shortcuts, ChordPro as shown, and no shortcut taken twice app-wide. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { makeScore } from '../score/interpret/fixtures';
import { DEFAULT_OVERRIDES, type Song } from '../score/types';
import { TRANSPOSE_LIMIT, useInterpretation } from '../state/interpretation';
import { useLibrary } from '../state/library';
import { commandShortcuts, getCommand, getCommands, isCommandEnabled, parseShortcut, runCommand } from './commands';
import { nextLevel, registerShellCommands } from './shellCommands';

let unregister: (() => void) | null = null;

beforeAll(async () => {
  // Every module that registers commands, as the app loads them at startup.
  await import('../audio/engine');
  const { installEditorCommands } = await import('../editor/commands');
  await import('../practice/commands');
  await new Promise((r) => setTimeout(r, 0)); // the engine registers its commands in a microtask
  installEditorCommands();
  unregister = registerShellCommands();
});

afterAll(() => unregister?.());

afterEach(() => {
  useInterpretation.getState().set({ transpose: 0, level: 'medium' });
  useLibrary.setState({ songs: {}, order: [], scores: {}, selectedId: null });
});

/** A canonical form of a key combination ("Mod+Shift+K", "Alt+ArrowUp"…). */
function canonical(s: string): string {
  const p = parseShortcut(s);
  return [p.mod && 'Mod', p.ctrl && 'Ctrl', p.alt && 'Alt', p.shift && 'Shift', p.key].filter(Boolean).join('+');
}

describe('shortcuts across the app', () => {
  it('never map one key combination to two commands', () => {
    const owner = new Map<string, string>();
    const clashes: string[] = [];
    for (const c of getCommands()) {
      for (const s of commandShortcuts(c)) {
        const k = canonical(s);
        const other = owner.get(k);
        if (other && other !== c.id) clashes.push(`${k}: ${other} / ${c.id}`);
        owner.set(k, c.id);
      }
    }
    expect(clashes).toEqual([]);
    // The ones this module adds are there.
    expect(getCommand('interpretation.transposeUp')?.shortcut).toBe('Alt+Shift+ArrowUp');
    expect(getCommand('interpretation.level.cycle')?.shortcut).toBe('Shift+L');
    // Zoom in answers to "=" and "+".
    expect(commandShortcuts(getCommand('view.zoomIn')!)).toEqual(['=', 'Plus']);
  });
});

describe('interpretation commands', () => {
  it('transpose the notation within its limits', async () => {
    await runCommand('interpretation.transposeUp');
    await runCommand('interpretation.transposeUp');
    expect(useInterpretation.getState().transpose).toBe(2);
    await runCommand('interpretation.transposeDown');
    expect(useInterpretation.getState().transpose).toBe(1);
    useInterpretation.getState().set({ transpose: TRANSPOSE_LIMIT });
    expect(isCommandEnabled(getCommand('interpretation.transposeUp'))).toBe(false);
    expect(isCommandEnabled(getCommand('interpretation.transposeDown'))).toBe(true);
  });

  it('cycle the level easy → medium → full → easy', async () => {
    expect(nextLevel('easy')).toBe('medium');
    expect(nextLevel('full')).toBe('easy');
    useInterpretation.getState().set({ level: 'full' });
    await runCommand('interpretation.level.cycle');
    expect(useInterpretation.getState().level).toBe('easy');
    await runCommand('interpretation.level.full');
    expect(useInterpretation.getState().level).toBe('full');
    expect(getCommand('interpretation.level.full')?.checked?.()).toBe(true);
  });
});

describe('Export ChordPro As Shown', () => {
  it('is enabled once the open song has a score, and exports the chart in the current key', async () => {
    const cmd = getCommand('file.export.chordproShown');
    expect(isCommandEnabled(cmd)).toBe(false);
    const score = makeScore({ title: 'Chart', bars: 8, seed: 3, progression: ['C', 'G', 'Am', 'F'] });
    const song = { id: 'cp', title: 'My/Song', artist: 'Band', overrides: DEFAULT_OVERRIDES } as unknown as Song;
    useLibrary.setState({ songs: { cp: song }, order: ['cp'], scores: { cp: score }, selectedId: 'cp' });
    expect(isCommandEnabled(getCommand('file.export.chordproShown'))).toBe(true);
    const { chordProAsShown } = await import('../panels/chords/exportChordPro');
    useInterpretation.getState().set({ instrument: 'piano', transpose: 2 });
    const file = chordProAsShown();
    expect(file.name).toBe('My Song.cho');
    expect(file.text).toContain('{title: My/Song}');
    expect(file.text).toContain('{key: D}'); // C major, two semitones up
    expect(file.text).toMatch(/\[D\]/);
    expect(file.text).not.toMatch(/\[C\]/);
  });
});
