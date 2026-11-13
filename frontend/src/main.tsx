import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'dockview/dist/styles/dockview.css';
import './theme/tokens.css';
import './theme/base.css';
import './theme/controls.css';
import './theme/dockview.css';
import './shell/shell.css';
import App from './App';
import { engine } from './audio/engine';
import { useLibrary } from './state/library';
import { useView } from './state/view';
import { useInterpretation } from './state/interpretation';
import { useUi } from './state/ui';
import { getCommands, runCommand } from './shell/commands';
import { notify, useToasts } from './shell/notify';
import { useDock } from './shell/dock/dockStore';

// Test/debug hook: Playwright scripts and the browser console can inspect or
// inject state (e.g. a fake song and score) without a backend.
declare global {
  interface Window {
    __overtone?: Record<string, unknown>;
  }
}
window.__overtone = {
  engine,
  useLibrary,
  useView,
  useInterpretation,
  useUi,
  // shell extras: toasts, commands and the dock (layout inspection in tests)
  useToasts,
  notify,
  commands: { run: runCommand, list: getCommands },
  useDock,
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
