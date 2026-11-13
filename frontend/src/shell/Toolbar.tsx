/**
 * Toolbar: Waveform/Multitrack editor mode, import, playback/display toggles,
 * the workspace switcher and the command search.
 */
import type { ReactNode } from 'react';
import clsx from 'clsx';
import { ArrowRightToLine, AudioLines, AudioWaveform, FolderOpen, Layers, Metronome, Music4, Repeat } from 'lucide-react';
import { engine } from '../audio/engine';
import { useEngineState } from '../audio/hooks';
import { useLibrary } from '../state/library';
import { useUi, WORKSPACES, type WorkspaceId } from '../state/ui';
import { useView } from '../state/view';
import { CommandSearch } from './CommandSearch';
import { formatShortcut, getCommand, runCommandOr as runOr, useCommands } from './commands';
import { openImportDialog } from './importer';
import { openContextMenu } from './menus/menuStore';

// Toggles prefer the owning module's command (the audio engine registers the
// transport toggles) so the toolbar behaves exactly like the menu and shortcut,
// and fall back to the engine API when that command is not registered.

/** "Title (⇧M)" when the command has a shortcut. */
function withShortcut(title: string, commandId: string): string {
  const s = getCommand(commandId)?.shortcut;
  return s ? `${title} (${formatShortcut(s)})` : title;
}

function ToolButton(props: {
  title: string;
  active?: boolean;
  disabled?: boolean;
  onClick(): void;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <button
      type="button"
      className={clsx('ot-icon-btn ot-tool-btn', { 'is-active': props.active })}
      title={props.title}
      aria-label={props.title}
      aria-pressed={props.active === undefined ? undefined : props.active}
      disabled={props.disabled}
      data-testid={props.testId}
      onMouseDown={(e) => e.preventDefault() /* don't steal focus from the editor */}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

function WorkspaceSwitcher() {
  const workspace = useUi((s) => s.workspace);
  const setWorkspace = useUi((s) => s.setWorkspace);
  const openMenu = (ws: WorkspaceId, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    openContextMenu({
      x: r.left,
      y: r.bottom + 2,
      label: 'Workspace',
      items: [
        ...WORKSPACES.map((w) => ({
          key: w.id,
          label: w.label,
          checked: w.id === ws,
          run: () => setWorkspace(w.id),
        })),
        { type: 'separator' as const, key: 'sep' },
        { key: 'reset', label: 'Reset Layout', run: () => useUi.getState().resetLayout('current') },
        { key: 'reset-all', label: 'Reset All Layouts', run: () => useUi.getState().resetLayout('all') },
      ],
    });
  };
  return (
    <div className="ot-workspaces" role="tablist" aria-label="Workspaces">
      {WORKSPACES.map((w) => {
        const active = w.id === workspace;
        return (
          <button
            key={w.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-workspace={w.id}
            className={clsx('ot-ws-btn', { 'is-active': active })}
            title={w.description}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => (active ? openMenu(w.id, e.currentTarget) : setWorkspace(w.id))}
            onContextMenu={(e) => {
              e.preventDefault();
              openMenu(workspace, e.currentTarget);
            }}
          >
            {w.label}
            {active && (
              <span className="ot-ws-menu" aria-hidden>
                <svg width="10" height="8" viewBox="0 0 10 8">
                  <path d="M0.5 0.75h9M0.5 4h9M0.5 7.25h9" stroke="currentColor" strokeWidth="1.3" />
                </svg>
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function Toolbar() {
  useCommands(); // refresh tooltips when other modules register their commands
  const mode = useView((s) => s.mode);
  const spectral = useView((s) => s.spectral);
  const follow = useView((s) => s.followPlayhead);
  const loaded = useEngineState((s) => s.loaded);
  const loopEnabled = useEngineState((s) => s.loopEnabled);
  const metronome = useEngineState((s) => s.metronome.enabled);
  const guide = useEngineState((s) => s.guide.enabled);

  const offline = useLibrary((s) => s.backend === 'offline');

  const toggleLoop = () =>
    runOr('transport.toggleLoop', () => {
      const next = !loopEnabled;
      // Loop the current selection when no loop range was set yet.
      const sel = useView.getState().selection;
      if (next && !engine.getState().loop && sel) engine.setLoop({ start: sel.start, end: sel.end });
      engine.setLoopEnabled(next);
    });

  return (
    <div className="ot-toolbar" role="toolbar" aria-label="Toolbar">
      <button
        type="button"
        className={clsx('ot-mode-btn', { 'is-active': mode === 'waveform' })}
        aria-pressed={mode === 'waveform'}
        title="Waveform editor: the mix with its spectral display"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => useView.getState().setMode('waveform')}
      >
        <AudioWaveform size={14} /> Waveform
      </button>
      <button
        type="button"
        className={clsx('ot-mode-btn', { 'is-active': mode === 'multitrack' })}
        aria-pressed={mode === 'multitrack'}
        title="Multitrack editor: one track per stem"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => useView.getState().setMode('multitrack')}
      >
        <Layers size={14} /> Multitrack
      </button>
      <span className="ot-toolbar-sep" />
      <ToolButton
        title={offline ? 'Import needs the backend (offline)' : `Import audio… (${formatShortcut('Mod+I')})`}
        disabled={offline}
        onClick={openImportDialog}
        testId="toolbar-import"
      >
        <FolderOpen size={15} />
      </ToolButton>
      <span className="ot-toolbar-sep" />
      <ToolButton
        title="Spectral display"
        active={spectral !== 'off'}
        onClick={() => useView.getState().setSpectral(spectral === 'off' ? 'split' : 'off')}
      >
        <AudioLines size={15} />
      </ToolButton>
      <ToolButton
        title="Follow playhead"
        active={follow}
        onClick={() => useView.getState().setFollowPlayhead(!follow)}
      >
        <ArrowRightToLine size={15} />
      </ToolButton>
      <ToolButton title={withShortcut('Loop playback', 'transport.toggleLoop')} active={loopEnabled} disabled={!loaded} onClick={toggleLoop}>
        <Repeat size={15} />
      </ToolButton>
      <ToolButton
        title={withShortcut('Metronome on the detected beats', 'transport.toggleMetronome')}
        active={metronome}
        onClick={() => runOr('transport.toggleMetronome', () => engine.setMetronome({ enabled: !metronome }))}
      >
        <Metronome size={15} />
      </ToolButton>
      <ToolButton
        title={withShortcut('Melody guide tone', 'transport.toggleGuide')}
        active={guide}
        onClick={() => runOr('transport.toggleGuide', () => engine.setGuide({ enabled: !guide }))}
      >
        <Music4 size={15} />
      </ToolButton>
      <span className="ot-toolbar-spacer" />
      <WorkspaceSwitcher />
      <CommandSearch />
    </div>
  );
}
