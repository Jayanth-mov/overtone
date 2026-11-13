/**
 * App root: starts the library session (REST + live events), the global
 * keyboard handler, the shell's commands and system polling, and renders the
 * Audition-style workspace.
 */
import { useEffect } from 'react';
import { installViewSync } from './editor/viewSync';
import { installShortcutHandler } from './shell/commands';
import { installDesktopBridge } from './shell/desktop';
import { Shell } from './shell/Shell';
import { registerShellCommands } from './shell/shellCommands';
import { startSystemPolling } from './shell/system';
import { useLibrary } from './state/library';

/**
 * The editor and practice modules register their commands (zoom, spectral
 * display, lanes, selection, practice start/stop…) when their code loads, which
 * otherwise happens only when their panel is in the layout. Load them at startup
 * (as the same lazy chunks), so the menus, shortcuts and command palette offer
 * those commands even while the panels are closed. Both installs are idempotent.
 */
function preloadCommandModules(): void {
  const warn = (what: string) => (err: unknown) => console.warn(`could not load the ${what} commands`, err);
  void import('./editor/commands').then((m) => m.installEditorCommands(), warn('editor'));
  void import('./practice/commands').catch(warn('practice'));
}

export default function App() {
  useEffect(() => {
    // The view store (selection, view range, duration) follows the selected song
    // from the start, whether or not the Editor panel is ever opened: Selection/View,
    // Playback and the transport's loop read it. Installed before the library
    // restores the last selection. Idempotent (the editor's commands install it too).
    const stopViewSync = installViewSync();
    void useLibrary.getState().init();
    const removeShortcuts = installShortcutHandler();
    const unregisterCommands = registerShellCommands();
    const stopSystemPolling = startSystemPolling();
    preloadCommandModules();
    // Mac app only: files opened from Finder or dropped on the Dock icon.
    const removeDesktopBridge = installDesktopBridge();
    return () => {
      removeShortcuts();
      unregisterCommands();
      stopSystemPolling();
      stopViewSync();
      removeDesktopBridge();
    };
  }, []);

  return <Shell />;
}
