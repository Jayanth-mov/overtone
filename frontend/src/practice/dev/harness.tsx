/**
 * Stand-alone page that hosts only the Practice panel inside a dock-like frame
 * (dev server: /src/practice/dev/harness.html). Used by the practice e2e tests
 * and for screenshots, so they do not depend on the rest of the workspace.
 *
 * It wires the same stores as the app (library init, shortcut handler) and
 * exposes window.__overtone like main.tsx. `?demo` injects a demo song without
 * a backend (the Playwright specs mock the API instead).
 */
import { StrictMode, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import '../../theme/tokens.css';
import '../../theme/base.css';
import { engine } from '../../audio/engine';
import PracticePanel from '../../panels/practice/PracticePanel';
import { installShortcutHandler } from '../../shell/commands';
import { useToasts } from '../../shell/notify';
import { useInterpretation } from '../../state/interpretation';
import { useLibrary } from '../../state/library';
import { useUi } from '../../state/ui';
import { useView } from '../../state/view';
import { demoScore, fixtureSong, renderDemoStem, wavBytes } from './fixtures';

declare global {
  interface Window {
    __overtone?: Record<string, unknown>;
  }
}

window.__overtone = { ...(window.__overtone ?? {}), engine, useLibrary, useView, useInterpretation, useUi, useToasts };
installShortcutHandler();

const params = new URLSearchParams(location.search);
if (params.has('demo')) {
  const score = demoScore('demo-song');
  // No backend in demo mode: answer the engine's audio requests with a synth rendering.
  const realFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const m = /\/api\/songs\/demo-song\/audio\/(?:stems\/)?([a-z]+)/.exec(url);
    if (m) {
      const bytes = wavBytes(renderDemoStem(score, m[1]), 44100);
      return Promise.resolve(new Response(new Blob([bytes as BlobPart], { type: 'audio/wav' }), { status: 200 }));
    }
    return realFetch(input, init);
  };
  const song = fixtureSong('demo-song', score.duration_s, ['vocals', 'drums', 'bass', 'piano', 'guitar', 'other'], 'Demo Song');
  useLibrary.setState({ songs: { [song.id]: song }, order: [song.id], scores: { [song.id]: score }, selectedId: song.id, initialized: true });
  void engine.load(song.id, { stems: song.stems, duration: song.duration_s });
} else {
  void useLibrary.getState().init();
}

function Toasts() {
  const toasts = useSyncExternalStore(useToasts.subscribe, () => useToasts.getState().toasts);
  return (
    <div style={{ position: 'fixed', right: 12, bottom: 12, display: 'flex', flexDirection: 'column', gap: 6, zIndex: 3000 }}>
      {toasts.map((t) => (
        <div
          key={t.id}
          data-testid="toast"
          data-kind={t.kind}
          style={{
            background: 'var(--ot-bg-menu)',
            border: '1px solid var(--ot-border)',
            borderLeft: `3px solid var(--ot-${t.kind === 'success' ? 'ok' : t.kind === 'warn' ? 'warn' : t.kind === 'error' ? 'error' : 'info'})`,
            padding: '6px 10px',
            borderRadius: 'var(--ot-radius-lg)',
            boxShadow: 'var(--ot-shadow-menu)',
            maxWidth: 360,
            fontSize: 'var(--ot-font-size-sm)',
          }}
        >
          <div style={{ color: 'var(--ot-text-strong)' }}>{t.title}</div>
          {t.message ? <div style={{ color: 'var(--ot-text-dim)' }}>{t.message}</div> : null}
        </div>
      ))}
    </div>
  );
}

function Frame() {
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', padding: 'var(--ot-gap)', background: 'var(--ot-gutter)' }}>
      <div
        style={{
          height: 'var(--ot-tab-h)',
          display: 'flex',
          alignItems: 'stretch',
          background: 'var(--ot-bg-header)',
          borderBottom: '1px solid var(--ot-divider)',
          flex: 'none',
        }}
      >
        {['Editor', 'Mixer', 'Sheet', 'Chords & Lyrics', 'Practice'].map((t) => (
          <div
            key={t}
            style={{
              padding: '0 12px',
              display: 'flex',
              alignItems: 'center',
              color: t === 'Practice' ? 'var(--ot-text-strong)' : 'var(--ot-text-dim)',
              background: t === 'Practice' ? 'var(--ot-bg-tab-active)' : 'transparent',
              boxShadow: t === 'Practice' ? 'inset 0 -2px 0 var(--ot-accent)' : 'none',
            }}
          >
            {t}
          </div>
        ))}
      </div>
      <div style={{ flex: 1, minHeight: 0, outline: '1px solid var(--ot-accent-dim)' }}>
        <PracticePanel />
      </div>
      <Toasts />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Frame />
  </StrictMode>,
);
