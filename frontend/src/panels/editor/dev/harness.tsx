/**
 * Stand-alone page for developing and testing the Editor panel at full size
 * (served by dev/vite.config.ts at /src/panels/editor/dev/harness.html).
 * It mounts the real EditorPanel inside a panel frame like the dock layout's,
 * talks to the backend (or Playwright's mocked /api), and exposes the same
 * `window.__overtone` test hook as the app.
 *
 * Query options: ?song=<id> selects a song once the library has loaded.
 */
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { Menu } from 'lucide-react';
import '../../../theme/tokens.css';
import '../../../theme/base.css';
import { engine } from '../../../audio/engine';
import { installShortcutHandler } from '../../../shell/commands';
import { useInterpretation } from '../../../state/interpretation';
import { selectSelectedSong, useLibrary } from '../../../state/library';
import { useUi } from '../../../state/ui';
import { useView } from '../../../state/view';
import EditorPanel from '../EditorPanel';

declare global {
  interface Window {
    __overtone?: Record<string, unknown>;
  }
}
window.__overtone = { engine, useLibrary, useView, useInterpretation, useUi };

const tab = {
  height: 'var(--ot-tab-h)',
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--ot-space-3)',
  padding: '0 var(--ot-space-5)',
  fontSize: 'var(--ot-font-size-sm)',
} as const;

function Harness() {
  const song = useLibrary(selectSelectedSong);
  useEffect(() => {
    const off = installShortcutHandler();
    void useLibrary
      .getState()
      .init()
      .then(() => {
        const want = new URLSearchParams(location.search).get('song');
        if (want && useLibrary.getState().songs[want]) useLibrary.getState().select(want);
      });
    return off;
  }, []);
  return (
    <div style={{ height: '100%', padding: 'var(--ot-gap)', background: 'var(--ot-gutter)', display: 'flex' }}>
      <section
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--ot-bg-panel)',
          boxShadow: 'inset 0 0 0 1px var(--ot-accent-dim)',
        }}
      >
        <header style={{ display: 'flex', background: 'var(--ot-bg-header)', borderBottom: '1px solid var(--ot-divider)' }}>
          <div style={{ ...tab, background: 'var(--ot-bg-tab-active)', color: 'var(--ot-text-strong)', boxShadow: 'inset 0 -2px 0 var(--ot-accent)' }}>
            Editor: {song ? song.filename : 'no song'}
            <Menu size={12} strokeWidth={1.75} />
          </div>
          <div style={{ ...tab, color: 'var(--ot-text-dim)' }}>Mixer</div>
        </header>
        <div style={{ flex: 1, minHeight: 0 }}>
          <EditorPanel />
        </div>
      </section>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
