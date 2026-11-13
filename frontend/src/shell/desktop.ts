/**
 * The Mac app (desktop/ — Electron) exposes `window.overtoneDesktop` through its
 * preload script and marks `<html data-desktop="darwin">`. In a plain browser
 * neither exists and everything here is a no-op.
 *
 * - Files opened with "Open With → Overtone" or dropped on the Dock icon arrive
 *   as bytes and go through the normal importer (toasts, progress, quality prefs).
 * - The menu bar doubles as the window's title bar there (see shell.css).
 */
import { importFiles } from './importer';

export interface DesktopFile {
  name: string;
  data: Uint8Array;
}

export interface DesktopBridge {
  platform: string;
  onOpenFiles(callback: (files: DesktopFile[]) => void): () => void;
  onStatus(callback: (text: string) => void): () => void;
}

declare global {
  interface Window {
    overtoneDesktop?: DesktopBridge;
  }
}

export function isDesktopApp(): boolean {
  return typeof window !== 'undefined' && !!window.overtoneDesktop;
}

/** Hook the Mac app's file-open events into the importer. Returns an uninstaller. */
export function installDesktopBridge(): () => void {
  const bridge = typeof window !== 'undefined' ? window.overtoneDesktop : undefined;
  if (!bridge) return () => {};
  return bridge.onOpenFiles((files) => {
    importFiles(files.map((f) => new File([f.data as BlobPart], f.name)));
  });
}
