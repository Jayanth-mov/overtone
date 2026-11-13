// Bridge between the Mac app and the workspace page (sandboxed, context-isolated).
// Exposes window.overtoneDesktop and marks <html data-desktop="darwin"> so the
// workspace can make room for the window buttons and use its menu bar as the
// title bar.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function mark(attr, value) {
  const apply = () => {
    if (value === null) delete document.documentElement.dataset[attr];
    else document.documentElement.dataset[attr] = value;
  };
  if (document.documentElement) apply();
  else window.addEventListener('DOMContentLoaded', apply, { once: true });
}

mark('desktop', process.platform);
ipcRenderer.on('overtone:fullscreen', (_e, on) => mark('fullscreen', on ? '1' : null));

contextBridge.exposeInMainWorld('overtoneDesktop', {
  platform: process.platform,
  /** Files opened from Finder or dropped on the Dock icon: [{ name, data: Uint8Array }]. */
  onOpenFiles(callback) {
    const listener = (_e, files) => callback(files);
    ipcRenderer.on('overtone:open-files', listener);
    ipcRenderer.send('overtone:ready-for-files');
    return () => ipcRenderer.removeListener('overtone:open-files', listener);
  },
  /** Engine start-up progress (used by the splash screen). */
  onStatus(callback) {
    const listener = (_e, text) => callback(text);
    ipcRenderer.on('overtone:status', listener);
    return () => ipcRenderer.removeListener('overtone:status', listener);
  },
});
