/**
 * Standalone page for developing and testing the audio module without the app
 * shell: the engine plus the Playback, Mixer and Levels panels in an
 * Audition-like arrangement, a minimal transport bar, and the same
 * `window.__overtone` hook the app exposes. Used by e2e/audio-*.spec.ts.
 */
import { StrictMode, Suspense, useEffect, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import '../../theme/tokens.css';
import '../../theme/base.css';
import { engine } from '../engine';
import { useEngineState, usePlayheadTime } from '../hooks';
import { getCommands, installShortcutHandler, runCommand } from '../../shell/commands';
import { useLibrary } from '../../state/library';
import { useView } from '../../state/view';
import LevelsPanel from '../../panels/levels/LevelsPanel';
import MixerPanel from '../../panels/mixer/MixerPanel';
import PlaybackFxPanel from '../../panels/playbackFx/PlaybackFxPanel';
import { formatTime } from '../../panels/playbackFx/keyName';

declare global {
  interface Window {
    __overtone?: Record<string, unknown>;
  }
}
window.__overtone = { engine, useLibrary, useView, commands: { run: runCommand, list: getCommands } };

function Frame(props: { title: string; children: ReactNode; style?: React.CSSProperties; testId?: string }) {
  return (
    <section style={{ display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, ...props.style }} data-testid={props.testId}>
      <header
        style={{
          height: 'var(--ot-tab-h)',
          lineHeight: 'var(--ot-tab-h)',
          padding: '0 var(--ot-space-4)',
          background: 'var(--ot-bg-header)',
          color: 'var(--ot-text-strong)',
          fontSize: 'var(--ot-font-size-sm)',
          borderBottom: '1px solid var(--ot-accent)',
          flex: 'none',
        }}
      >
        {props.title} <span style={{ color: 'var(--ot-text-faint)', marginLeft: 4 }}>≡</span>
      </header>
      <div style={{ flex: 1, minHeight: 0 }}>
        <Suspense fallback={null}>{props.children}</Suspense>
      </div>
    </section>
  );
}

function Transport() {
  const t = usePlayheadTime(30);
  const playing = useEngineState((s) => s.playing);
  const counting = useEngineState((s) => s.countingIn);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, height: '100%', padding: '0 12px', background: 'var(--ot-bg-panel)' }}>
      <span data-testid="timecode" style={{ color: 'var(--ot-timecode)', fontSize: 'var(--ot-font-size-timecode)', fontVariantNumeric: 'tabular-nums' }}>
        {formatTime(t)}
      </span>
      <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => void engine.toggle()} data-testid="play">
        {playing ? 'Pause' : 'Play'}
      </button>
      <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => engine.stop()}>
        Stop
      </button>
      {counting && <span style={{ color: 'var(--ot-warn)' }}>Count-in…</span>}
    </div>
  );
}

function Harness() {
  useEffect(() => installShortcutHandler(), []);
  return (
    <div
      style={{
        height: '100%',
        display: 'grid',
        gridTemplateColumns: '300px 1fr',
        gridTemplateRows: '1fr 56px 78px',
        gap: 'var(--ot-gap)',
        background: 'var(--ot-gutter)',
      }}
    >
      <Frame title="Playback" style={{ gridRow: '1 / span 2' }} testId="frame-playback">
        <PlaybackFxPanel />
      </Frame>
      <Frame title="Mixer" testId="frame-mixer">
        <MixerPanel />
      </Frame>
      <Transport />
      <Frame title="Levels" style={{ gridColumn: '1 / span 2' }} testId="frame-levels">
        <LevelsPanel />
      </Frame>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
