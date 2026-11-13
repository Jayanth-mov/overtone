import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  commandForEvent,
  commandShortcuts,
  formatShortcut,
  getCommands,
  getRecentCommandIds,
  installShortcutHandler,
  isKeyOwnedByTarget,
  isMac,
  matchesShortcut,
  recordCommandUse,
  registerCommand,
  registerCommands,
  runCommand,
  runCommandOr,
  suspendShortcuts,
} from './commands';
import { useToasts } from './notify';

const mod = isMac ? { metaKey: true } : { ctrlKey: true };
const key = (k: string, init: KeyboardEventInit = {}) => new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((c) => c());
  useToasts.getState().dismissAll();
});

describe('shortcut matching', () => {
  it('matches modifiers exactly', () => {
    expect(matchesShortcut(key('i', mod), 'Mod+I')).toBe(true);
    expect(matchesShortcut(key('i'), 'Mod+I')).toBe(false);
    expect(matchesShortcut(key('i', { ...mod, shiftKey: true }), 'Mod+I')).toBe(false);
    expect(matchesShortcut(key('D', { shiftKey: true }), 'Shift+D')).toBe(true);
    expect(matchesShortcut(key('d'), 'Shift+D')).toBe(false);
  });

  it('treats symbol keys as implying their shift state', () => {
    expect(matchesShortcut(key('?', { shiftKey: true }), '?')).toBe(true);
    expect(matchesShortcut(key('=', {}), '=')).toBe(true);
    expect(matchesShortcut(key(',', mod), 'Mod+,')).toBe(true);
  });

  it('matches Space by code and named keys', () => {
    expect(matchesShortcut(new KeyboardEvent('keydown', { key: ' ', code: 'Space' }), 'Space')).toBe(true);
    expect(matchesShortcut(key('ArrowLeft'), 'ArrowLeft')).toBe(true);
    expect(matchesShortcut(key('1'), '1')).toBe(true);
  });

  it('writes the plus key as Plus, "+" or Mod++', () => {
    const plus = key('+', { shiftKey: true, code: 'Equal' });
    expect(matchesShortcut(plus, 'Plus')).toBe(true);
    expect(matchesShortcut(plus, '+')).toBe(true);
    expect(matchesShortcut(key('+', { code: 'NumpadAdd' }), 'Plus')).toBe(true);
    expect(matchesShortcut(key('+', mod), 'Mod++')).toBe(true);
    expect(matchesShortcut(key('+', mod), 'Plus')).toBe(false);
    expect(matchesShortcut(key('='), 'Plus')).toBe(false);
    expect(formatShortcut('Plus')).toBe('+');
  });

  it('formats shortcuts for display', () => {
    expect(formatShortcut('Mod+I')).toBe(isMac ? '⌘I' : 'Ctrl+I');
    expect(formatShortcut('Shift+D')).toBe(isMac ? '⇧D' : 'Shift+D');
    expect(formatShortcut('ArrowLeft')).toBe('←');
    expect(formatShortcut(undefined)).toBe('');
  });
});

describe('registry', () => {
  it('registers, replaces and unregisters only its own instance', () => {
    const a = { id: 't.cmd', title: 'A', run: vi.fn() };
    const b = { id: 't.cmd', title: 'B', run: vi.fn() };
    const offA = registerCommand(a);
    const offB = registerCommand(b);
    expect(getCommands().filter((c) => c.id === 't.cmd')).toEqual([b]);
    offA(); // stale unregister must not remove the replacement
    expect(getCommands().some((c) => c.id === 't.cmd')).toBe(true);
    offB();
    expect(getCommands().some((c) => c.id === 't.cmd')).toBe(false);
  });

  it('runs enabled commands and reports failures as toasts', async () => {
    const ok = vi.fn();
    cleanups.push(
      registerCommands([
        { id: 't.ok', title: 'OK', run: ok },
        { id: 't.off', title: 'Off', run: vi.fn(), enabled: () => false },
        {
          id: 't.fail',
          title: 'Explode',
          run: () => {
            throw new Error('kaboom');
          },
        },
      ]),
    );
    expect(await runCommand('t.ok')).toBe(true);
    expect(ok).toHaveBeenCalledOnce();
    expect(await runCommand('t.off')).toBe(false);
    expect(await runCommand('t.missing')).toBe(false);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runCommand('t.fail')).toBe(false);
    expect(useToasts.getState().toasts.at(-1)).toMatchObject({ kind: 'error', title: 'Explode failed', message: 'kaboom' });
  });

  it('runCommandOr falls back when the command is not registered', () => {
    const fallback = vi.fn();
    runCommandOr('t.nothere', fallback);
    expect(fallback).toHaveBeenCalledOnce();
    const run = vi.fn();
    cleanups.push(registerCommand({ id: 't.here', title: 'Here', run }));
    runCommandOr('t.here', fallback);
    expect(run).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledOnce();
  });

  it('keeps a most-recently-used list without duplicates', () => {
    recordCommandUse('a');
    recordCommandUse('b');
    recordCommandUse('a');
    expect(getRecentCommandIds().slice(0, 2)).toEqual(['a', 'b']);
  });
});

describe('global shortcut handler', () => {
  it('runs the matching enabled command and skips text inputs, suspension and disabled commands', async () => {
    const run = vi.fn();
    const disabledRun = vi.fn();
    cleanups.push(
      registerCommands([
        { id: 't.k', title: 'K', shortcut: 'Shift+K', run: disabledRun, enabled: () => false },
        { id: 't.k2', title: 'K2', shortcut: 'Shift+K', run },
      ]),
    );
    cleanups.push(installShortcutHandler());

    window.dispatchEvent(key('K', { shiftKey: true }));
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(disabledRun).not.toHaveBeenCalled();

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.dispatchEvent(key('K', { shiftKey: true }));
    input.remove();

    const release = suspendShortcuts();
    window.dispatchEvent(key('K', { shiftKey: true }));
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(run).toHaveBeenCalledOnce();
  });

  it('runs a command from any of its aliases (zoom in on =, + and the numpad +)', async () => {
    const run = vi.fn();
    cleanups.push(registerCommand({ id: 't.zoom', title: 'Zoom In', shortcut: '=', aliases: ['Plus'], run }));
    cleanups.push(installShortcutHandler());
    expect(commandShortcuts({ shortcut: '=', aliases: ['Plus', '='] })).toEqual(['=', 'Plus']);
    expect(commandShortcuts({ aliases: ['Plus'] })).toEqual(['Plus']);
    window.dispatchEvent(key('='));
    window.dispatchEvent(key('+', { shiftKey: true, code: 'Equal' }));
    window.dispatchEvent(key('+', { code: 'NumpadAdd' }));
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  });

  it('leaves a focused slider its own keys (arrows, Home/End, Page Up/Down)', async () => {
    const nudge = vi.fn();
    const home = vi.fn();
    const play = vi.fn();
    const transpose = vi.fn();
    cleanups.push(
      registerCommands([
        { id: 't.nudge', title: 'Nudge', shortcut: 'ArrowRight', run: nudge },
        { id: 't.home', title: 'Start', shortcut: 'Home', run: home },
        { id: 't.play', title: 'Play', shortcut: 'Space', run: play },
        { id: 't.up', title: 'Transpose', shortcut: 'Alt+ArrowUp', run: transpose },
      ]),
    );
    cleanups.push(installShortcutHandler());
    const range = document.createElement('input');
    range.type = 'range';
    const fader = document.createElement('div');
    fader.setAttribute('role', 'slider');
    fader.tabIndex = 0;
    const radio = document.createElement('input');
    radio.type = 'radio';
    document.body.append(range, fader, radio);
    try {
      for (const el of [range, fader, radio]) {
        for (const k of ['ArrowRight', 'Home']) {
          const ev = key(k);
          el.dispatchEvent(ev);
          expect(ev.defaultPrevented).toBe(false); // the browser (or the widget) moves the slider
          expect(isKeyOwnedByTarget(ev)).toBe(true);
        }
      }
      // Other keys, and combinations with Alt / Mod, still reach the shortcuts.
      range.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
      range.dispatchEvent(key('ArrowUp', { altKey: true }));
      // Elsewhere the same keys are shortcuts.
      window.dispatchEvent(key('ArrowRight'));
      window.dispatchEvent(key('Home'));
      await vi.waitFor(() => expect(transpose).toHaveBeenCalledOnce());
      expect(play).toHaveBeenCalledOnce();
      expect(nudge).toHaveBeenCalledOnce();
      expect(home).toHaveBeenCalledOnce();
    } finally {
      range.remove();
      fader.remove();
      radio.remove();
    }
  });

  it('ignores auto-repeat for commands that opt out', async () => {
    const run = vi.fn();
    cleanups.push(registerCommand({ id: 't.once', title: 'Once', shortcut: 'Shift+O', run, repeat: false }));
    cleanups.push(installShortcutHandler());
    const ev = key('O', { shiftKey: true, repeat: true });
    window.dispatchEvent(ev);
    await new Promise((r) => setTimeout(r, 0));
    expect(run).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(true); // still swallowed, so the browser does nothing either
    expect(commandForEvent(key('O', { shiftKey: true }))?.id).toBe('t.once');
  });
});
