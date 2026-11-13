/**
 * Command registry: every user action that can appear in a menu, toolbar,
 * keyboard shortcut or the command palette is a Command.
 *
 * Any module may register commands (usually at module load or in a top-level
 * effect). The shell owns the keyboard handler, menus and the palette.
 *
 * Shortcut syntax: modifiers joined with "+", then the key, e.g. "Space",
 * "Mod+I" (Mod = ⌘ on Mac / Ctrl elsewhere), "Shift+D", "=", "-", "Home",
 * "ArrowLeft", "1"; the plus key itself is "Plus" (or "+", "Mod++"). A command
 * may list `aliases`: further key combinations that run it (e.g. zoom in on
 * "=" and on "+", which is Shift+= on most layouts and the numpad's +).
 * Shortcuts are ignored while a text field has the focus, and a focused slider
 * keeps its own keys (arrows, Home/End, Page Up/Down).
 *
 * Menus place commands by `category` (see src/shell/menuModel.ts): "File",
 * "Edit", "View", "Transport", "Window" and "Help" map to those menus; other
 * categories are routed to the closest menu and always appear in the palette.
 */
import { useSyncExternalStore } from 'react';
import { errorMessage, notify } from './notify';

export interface Command {
  id: string;
  title: string;
  /** Menu or palette group, e.g. "Transport", "View", "File". */
  category?: string;
  /** The shortcut shown in menus, the palette and the shortcuts list. */
  shortcut?: string;
  /** More key combinations that run the command (listed after the main one in the shortcuts list). */
  aliases?: readonly string[];
  run: () => void | Promise<void>;
  /** When provided and false, the command is shown disabled and its shortcut is ignored. */
  enabled?: () => boolean;
  /** Optional checkmark state for toggle commands in menus. */
  checked?: () => boolean;
  /** Extra words the command palette matches on (synonyms). */
  keywords?: string[];
  /** Set to false to ignore auto-repeated keydown events for this shortcut. Default: repeats allowed. */
  repeat?: boolean;
}

const commands = new Map<string, Command>();
const listeners = new Set<() => void>();
let snapshot: Command[] = [];

function emit() {
  snapshot = Array.from(commands.values());
  for (const l of listeners) l();
}

/** Register (or replace) a command. Returns an unregister function. */
export function registerCommand(cmd: Command): () => void {
  commands.set(cmd.id, cmd);
  emit();
  return () => {
    if (commands.get(cmd.id) === cmd) {
      commands.delete(cmd.id);
      emit();
    }
  };
}

export function registerCommands(cmds: Command[]): () => void {
  const offs = cmds.map(registerCommand);
  return () => offs.forEach((off) => off());
}

export function getCommand(id: string): Command | undefined {
  return commands.get(id);
}

export function getCommands(): Command[] {
  return snapshot;
}

/** True when the command exists and is not disabled. */
export function isCommandEnabled(cmd: Command | undefined): boolean {
  if (!cmd) return false;
  try {
    return !cmd.enabled || cmd.enabled();
  } catch {
    return false;
  }
}

export function isCommandChecked(cmd: Command | undefined): boolean {
  if (!cmd?.checked) return false;
  try {
    return cmd.checked();
  } catch {
    return false;
  }
}

/**
 * Run a command by id. Returns false when it does not exist or is disabled.
 * Errors thrown by the command are reported as a toast, never re-thrown.
 */
export async function runCommand(id: string): Promise<boolean> {
  const cmd = commands.get(id);
  if (!cmd || !isCommandEnabled(cmd)) return false;
  try {
    await cmd.run();
    return true;
  } catch (err) {
    console.error(`command ${id} failed`, err);
    notify({ kind: 'error', title: `${cmd.title} failed`, message: errorMessage(err) });
    return false;
  }
}

/**
 * Run the command when it is registered (so the owning module's behaviour is
 * used everywhere), otherwise run `fallback`.
 */
export function runCommandOr(id: string, fallback: () => void): void {
  if (commands.has(id)) void runCommand(id);
  else fallback();
}

export function useCommands(): Command[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => snapshot,
    () => snapshot,
  );
}

// --------------------------------------------------------------------------- //
// Recently used commands: the palette records what it runs and lists those first
// --------------------------------------------------------------------------- //

const MRU_KEY = 'overtone.commands.recent.v1';
const MRU_MAX = 12;
let mru: string[] | null = null;

function loadMru(): string[] {
  if (mru) return mru;
  try {
    const raw = localStorage.getItem(MRU_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    mru = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string').slice(0, MRU_MAX) : [];
  } catch {
    mru = [];
  }
  return mru;
}

export function recordCommandUse(id: string): void {
  const list = [id, ...loadMru().filter((x) => x !== id)].slice(0, MRU_MAX);
  mru = list;
  try {
    localStorage.setItem(MRU_KEY, JSON.stringify(list));
  } catch {
    /* storage unavailable */
  }
}

/** Most recently used command ids, newest first. */
export function getRecentCommandIds(): string[] {
  return [...loadMru()];
}

// --------------------------------------------------------------------------- //
// Shortcut matching
// --------------------------------------------------------------------------- //

export const isMac =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

interface ParsedShortcut {
  mod: boolean;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  key: string;
}

export function parseShortcut(s: string): ParsedShortcut {
  // The plus key is written "Plus" ("Mod+Plus"); "+" alone and "Mod++" work too.
  const parts = s.split('+');
  let key = parts.pop() ?? '';
  if (key === '' && parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop();
    key = '+';
  }
  if (key === 'Plus') key = '+';
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  return {
    mod: mods.has('mod') || mods.has('cmd') || mods.has('meta'),
    shift: mods.has('shift'),
    alt: mods.has('alt') || mods.has('option'),
    ctrl: mods.has('ctrl') && isMac,
    key: key.length === 1 ? key.toLowerCase() : key,
  };
}

function eventKey(e: KeyboardEvent): string {
  if (e.code === 'Space') return 'Space';
  const k = e.key;
  return k.length === 1 ? k.toLowerCase() : k;
}

/** Every key combination of a command: its shortcut first, then its aliases. */
export function commandShortcuts(cmd: Pick<Command, 'shortcut' | 'aliases'>): string[] {
  const out: string[] = [];
  if (cmd.shortcut) out.push(cmd.shortcut);
  for (const a of cmd.aliases ?? []) if (a && !out.includes(a)) out.push(a);
  return out;
}

export function matchesShortcut(e: KeyboardEvent, shortcut: string): boolean {
  const p = parseShortcut(shortcut);
  const modPressed = isMac ? e.metaKey : e.ctrlKey;
  if (p.mod !== modPressed) return false;
  if (p.alt !== e.altKey) return false;
  if (isMac && p.ctrl !== e.ctrlKey) return false;
  const key = eventKey(e);
  // For symbol keys ("=", "-", "\\") shift state is implied by the key itself.
  const symbol = p.key.length === 1 && !/[a-z0-9]/.test(p.key);
  if (!symbol && p.shift !== e.shiftKey) return false;
  return key === p.key || (p.key === 'Space' && key === ' ');
}

const KEY_LABELS: Record<string, string> = {
  Space: 'Space',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Home: 'Home',
  End: 'End',
  Enter: '↩',
  Escape: 'Esc',
  Backspace: '⌫',
  Delete: '⌦',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Tab: '⇥',
};

/** Display form, e.g. "⌘I" on Mac or "Ctrl+I" elsewhere. */
export function formatShortcut(s: string | undefined): string {
  if (!s) return '';
  const p = parseShortcut(s);
  const key = KEY_LABELS[p.key] ?? p.key.toUpperCase();
  if (isMac) return `${p.ctrl ? '⌃' : ''}${p.alt ? '⌥' : ''}${p.shift ? '⇧' : ''}${p.mod ? '⌘' : ''}${key}`;
  return [p.mod && 'Ctrl', p.alt && 'Alt', p.shift && 'Shift', key].filter(Boolean).join('+');
}

/** The separate key caps of a shortcut, e.g. ["⌘", "I"] (for <kbd> rendering). */
export function shortcutKeys(s: string | undefined): string[] {
  if (!s) return [];
  const p = parseShortcut(s);
  const key = KEY_LABELS[p.key] ?? p.key.toUpperCase();
  if (isMac) return [p.ctrl && '⌃', p.alt && '⌥', p.shift && '⇧', p.mod && '⌘', key].filter(Boolean) as string[];
  return [p.mod && 'Ctrl', p.alt && 'Alt', p.shift && 'Shift', key].filter(Boolean) as string[];
}

export function isTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return !['checkbox', 'radio', 'range', 'button', 'submit'].includes(type);
  }
  return false;
}

/** Keys a focused slider (or radio button) moves itself with. */
const NAVIGATION_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
const SLIDER_ROLES = new Set(['slider', 'spinbutton', 'scrollbar']);

/**
 * True when the focused element uses this key itself, so it must not also run a
 * global shortcut: a slider (`<input type=range>` or role="slider") and a
 * radio button move with the arrows, Home/End and Page Up/Down. Combinations
 * with Mod, Ctrl or Alt (e.g. Alt+↑ transpose) still reach the shortcuts.
 */
export function isKeyOwnedByTarget(e: Pick<KeyboardEvent, 'key' | 'target' | 'metaKey' | 'ctrlKey' | 'altKey'>): boolean {
  const target = e.target;
  if (!(target instanceof HTMLElement)) return false;
  if (!NAVIGATION_KEYS.has(e.key) || e.metaKey || e.ctrlKey || e.altKey) return false;
  if (target instanceof HTMLInputElement) return target.type === 'range' || target.type === 'radio';
  const role = target.getAttribute('role');
  return role !== null && SLIDER_ROLES.has(role);
}

// Modal UI (dialogs, open menus, the palette) suspends global shortcuts while it is up.
let suspended = 0;

/** Suspend global shortcuts until the returned function is called. Nestable. */
export function suspendShortcuts(): () => void {
  suspended++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    suspended = Math.max(0, suspended - 1);
  };
}

export function shortcutsSuspended(): boolean {
  return suspended > 0;
}

/** Find the enabled command a keyboard event triggers, if any. */
export function commandForEvent(e: KeyboardEvent): Command | undefined {
  for (const cmd of commands.values()) {
    if (!commandShortcuts(cmd).some((s) => matchesShortcut(e, s))) continue;
    if (!isCommandEnabled(cmd)) continue;
    return cmd;
  }
  return undefined;
}

let installed = false;

/** Attach the global keyboard handler once (the shell calls this at startup). */
export function installShortcutHandler(): () => void {
  if (installed || typeof window === 'undefined') return () => {};
  installed = true;
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || suspended > 0 || isTextInput(e.target) || isKeyOwnedByTarget(e)) return;
    const cmd = commandForEvent(e);
    if (!cmd) return;
    e.preventDefault();
    if (e.repeat && cmd.repeat === false) return;
    void runCommand(cmd.id);
  };
  window.addEventListener('keydown', onKey);
  return () => {
    window.removeEventListener('keydown', onKey);
    installed = false;
  };
}
