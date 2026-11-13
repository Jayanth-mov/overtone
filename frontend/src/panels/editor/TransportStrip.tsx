/**
 * The strip at the bottom of the Editor: big timecode (clock or bars:beats,
 * updated every frame without React), transport buttons, follow / snap, the
 * pipeline status of a song still processing, lane and display toggles, and
 * zoom buttons.
 */
import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import {
  AudioWaveform,
  Circle,
  FastForward,
  Locate,
  Magnet,
  Pause,
  Play,
  Rainbow,
  Repeat,
  Rewind,
  Rows2,
  Scan,
  SkipBack,
  SkipForward,
  Square,
  UnfoldHorizontal,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { engine } from '../../audio/engine';
import { subscribeFrame, useEngineState } from '../../audio/hooks';
import { STAGE_ORDER, type Song, type StageName } from '../../score/types';
import { formatShortcut, getCommand } from '../../shell/commands';
import { useView, type ViewState } from '../../state/view';
import { playheadAnchor, toggleLoop } from '../../editor/commands';
import { ZOOM_STEP } from '../../editor/coords';
import { formatTimecode } from '../../editor/ruler';
import type { EditorScoreData } from '../../editor/scoreData';

const STAGE_LABEL: Record<StageName, string> = {
  ingest: 'Preparing audio',
  rhythm: 'Finding beats',
  separate: 'Separating stems',
  harmony: 'Detecting chords',
  melody: 'Transcribing melody',
  lyrics: 'Transcribing lyrics',
  notes: 'Transcribing notes',
  score: 'Building score',
};

/** "Separating stems 42%" for the running stage, or null when idle. */
export function processingStatus(song: Song | null): string | null {
  if (!song || (song.status !== 'processing' && song.status !== 'queued')) return null;
  for (const stage of STAGE_ORDER) {
    const st = song.stages?.[stage];
    if (st?.status === 'running') return `${STAGE_LABEL[stage]} ${Math.round((st.progress ?? 0) * 100)}%`;
  }
  return song.status === 'queued' ? 'Queued for analysis' : 'Analysing…';
}

/** Tooltip text with the shortcut of the first of `commandIds` that has one, e.g. "Zoom In (=)". */
function tip(title: string, ...commandIds: string[]): string {
  const sc = commandIds.map((id) => getCommand(id)?.shortcut).find(Boolean);
  return sc ? `${title} (${formatShortcut(sc)})` : title;
}

function TBtn({
  label,
  title,
  onClick,
  pressed,
  disabled,
  className,
  children,
  ...rest
}: {
  label: string;
  title?: string;
  onClick?: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  pressed?: boolean;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
  onPointerDown?: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  onPointerUp?: () => void;
  onPointerCancel?: () => void;
  onLostPointerCapture?: () => void;
}) {
  return (
    <button
      type="button"
      className={`ot-ed-tbtn${className ? ` ${className}` : ''}`}
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      onMouseDown={keepFocus}
      {...rest}
    >
      {children}
    </button>
  );
}

/** Press-and-hold seeking for rewind / fast-forward (a tap jumps one second). */
function useScrubButton(direction: -1 | 1) {
  const timer = useRef<number | null>(null);
  const stop = () => {
    if (timer.current !== null) window.clearInterval(timer.current);
    timer.current = null;
  };
  useEffect(() => stop, []);
  const jump = (seconds: number) => {
    const d = useView.getState().duration || engine.getState().duration;
    const t = engine.getTime() + direction * seconds;
    engine.seek(Math.max(0, d > 0 ? Math.min(d, t) : t));
  };
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      stop();
      jump(1);
      let ticks = 0;
      timer.current = window.setInterval(() => {
        ticks++;
        jump(ticks > 12 ? 1 : 0.5); // speeds up the longer it is held
      }, 110);
    },
    onPointerUp: stop,
    onPointerCancel: stop,
    onLostPointerCapture: stop,
    // Keyboard activation (Enter / Space) arrives as a click with detail 0.
    onKeyboardClick: () => jump(5),
  };
}

/** Clicking a toolbar button must not move keyboard focus to it (global shortcuts stay live). */
export const keepFocus = (e: ReactMouseEvent) => e.preventDefault();

const ICON = { size: 14, strokeWidth: 1.75 } as const;
const SOLID = { ...ICON, fill: 'currentColor' } as const;

const LANES: { id: keyof ViewState['showLanes']; label: string; title: string }[] = [
  { id: 'sections', label: 'Sections', title: 'Show the sections lane' },
  { id: 'chords', label: 'Chords', title: 'Show the chords lane' },
  { id: 'beats', label: 'Grid', title: 'Show bar and beat grid lines' },
  { id: 'lyrics', label: 'Lyrics', title: 'Show the lyrics lane' },
];

export function TransportStrip({
  song,
  data,
  enabled,
}: {
  song: Song | null;
  data: EditorScoreData | null;
  /** False when there is nothing to play (no song, or audio not ready). */
  enabled: boolean;
}) {
  const timeFormat = useView((s) => s.timeFormat);
  const follow = useView((s) => s.followPlayhead);
  const snap = useView((s) => s.snap);
  const mode = useView((s) => s.mode);
  const spectral = useView((s) => s.spectral);
  const lanes = useView((s) => s.showLanes);
  const hasSelection = useView((s) => s.selection !== null);
  const duration = useView((s) => s.duration);
  const playing = useEngineState((s) => s.playing);
  const loopEnabled = useEngineState((s) => s.loopEnabled);
  const engineReady = useEngineState((s) => s.loaded && !!song && s.songId === song.id);
  const canPlay = enabled && engineReady;
  const hasView = enabled && duration > 0;

  const timecodeRef = useRef<HTMLButtonElement>(null);
  const fmt = useRef({ timeFormat, data });
  fmt.current = { timeFormat, data };
  useEffect(() => {
    let last = '';
    const render = (t: number) => {
      const el = timecodeRef.current;
      if (!el) return;
      const d = fmt.current.data;
      const text = formatTimecode(t, fmt.current.timeFormat, d?.clock ?? null);
      if (text !== last) {
        last = text;
        el.textContent = text;
      }
    };
    render(engine.getTime());
    return subscribeFrame(render);
  }, []);
  // Re-render the text immediately when the format changes while paused.
  useEffect(() => {
    const el = timecodeRef.current;
    if (el) el.textContent = formatTimecode(engine.getTime(), timeFormat, data?.clock ?? null);
  }, [timeFormat, data]);

  const rewind = useScrubButton(-1);
  const forward = useScrubButton(1);
  const status = processingStatus(song);
  const barsAvailable = !!data?.clock;

  return (
    <div className="ot-ed-transport" data-timeline-ignore>
      <button
        ref={timecodeRef}
        type="button"
        className="ot-ed-timecode"
        onMouseDown={keepFocus}
        data-testid="editor-timecode"
        title={
          timeFormat === 'bars' && !barsAvailable
            ? 'Bars & beats appear once the beat grid is analysed. Click for clock time.'
            : `Click to show ${timeFormat === 'time' ? 'bars & beats' : 'clock time'}`
        }
        onClick={() => useView.getState().toggleTimeFormat()}
      >
        0:00.000
      </button>

      <div className="ot-ed-tgroup" role="group" aria-label="Transport">
        <TBtn label="Stop" title="Stop (return to where playback started)" disabled={!canPlay} onClick={() => engine.stop()}>
          <Square {...SOLID} size={12} />
        </TBtn>
        <TBtn
          label={playing ? 'Pause' : 'Play'}
          title={playing ? 'Pause (Space)' : 'Play (Space)'}
          disabled={!canPlay}
          className="is-play"
          pressed={playing}
          onClick={() => void engine.toggle()}
        >
          {playing ? <Pause {...SOLID} /> : <Play {...SOLID} />}
        </TBtn>
        <TBtn label="Go to start" title="Move playhead to start (Home)" disabled={!hasView} onClick={() => engine.seek(0)}>
          <SkipBack {...SOLID} />
        </TBtn>
        <TBtn
          label="Rewind"
          title="Rewind (hold to keep rewinding)"
          disabled={!hasView}
          onPointerDown={rewind.onPointerDown}
          onPointerUp={rewind.onPointerUp}
          onPointerCancel={rewind.onPointerCancel}
          onLostPointerCapture={rewind.onLostPointerCapture}
          onClick={(e) => e.detail === 0 && rewind.onKeyboardClick()}
        >
          <Rewind {...SOLID} />
        </TBtn>
        <TBtn
          label="Fast forward"
          title="Fast forward (hold to keep going)"
          disabled={!hasView}
          onPointerDown={forward.onPointerDown}
          onPointerUp={forward.onPointerUp}
          onPointerCancel={forward.onPointerCancel}
          onLostPointerCapture={forward.onLostPointerCapture}
          onClick={(e) => e.detail === 0 && forward.onKeyboardClick()}
        >
          <FastForward {...SOLID} />
        </TBtn>
        <TBtn label="Go to end" title="Move playhead to end (End)" disabled={!hasView} onClick={() => engine.seek(duration)}>
          <SkipForward {...SOLID} />
        </TBtn>
        <TBtn label="Record" title="Recording is not available in Overtone" disabled className="is-record">
          <Circle {...SOLID} size={12} />
        </TBtn>
        <TBtn
          label="Loop playback"
          // L belongs to the audio module's loop command when it is registered (same behaviour).
          title={tip(hasSelection ? 'Loop the selection' : 'Loop playback', 'transport.toggleLoop', 'view.loopSelection')}
          pressed={loopEnabled}
          disabled={!hasView}
          onClick={toggleLoop}
        >
          <Repeat {...ICON} />
        </TBtn>
      </div>

      <div className="ot-ed-tgroup" role="group" aria-label="Editing aids">
        <TBtn
          label="Follow playhead"
          title="Follow playhead: turn the page when it runs off screen"
          pressed={follow}
          onClick={() => useView.getState().setFollowPlayhead(!follow)}
        >
          <Locate {...ICON} />
        </TBtn>
        <TBtn
          label="Snap to beats"
          title="Snap selection edges to beats (hold Alt to bypass)"
          pressed={snap}
          onClick={() => useView.getState().setSnap(!snap)}
        >
          <Magnet {...ICON} />
        </TBtn>
      </div>

      <div className="ot-ed-tstatus" aria-live="polite">
        {status && (
          <>
            <span className="ot-ed-spinner" aria-hidden="true" />
            {status}
          </>
        )}
      </div>

      <div className="ot-ed-tgroup ot-ed-lanechips" role="group" aria-label="Lanes">
        {LANES.map((l) => (
          <button
            key={l.id}
            type="button"
            className="ot-ed-chip"
            onMouseDown={keepFocus}
            aria-pressed={lanes[l.id]}
            title={l.title}
            onClick={() => useView.getState().toggleLane(l.id)}
          >
            {l.label}
          </button>
        ))}
      </div>

      {mode === 'waveform' && (
        <div className="ot-ed-tgroup ot-ed-displaymodes" role="group" aria-label="Display">
          <TBtn label="Waveform only" title="Waveform only" pressed={spectral === 'off'} onClick={() => useView.getState().setSpectral('off')}>
            <AudioWaveform {...ICON} />
          </TBtn>
          <TBtn
            label="Waveform and spectral display"
            title={tip('Waveform + spectral display', 'view.spectral.toggle')}
            pressed={spectral === 'split'}
            onClick={() => useView.getState().setSpectral('split')}
          >
            <Rows2 {...ICON} />
          </TBtn>
          <TBtn label="Spectral display only" title="Spectral display only" pressed={spectral === 'only'} onClick={() => useView.getState().setSpectral('only')}>
            <Rainbow {...ICON} />
          </TBtn>
        </div>
      )}

      <div className="ot-ed-tgroup" role="group" aria-label="Zoom">
        <TBtn label="Zoom in" title={tip('Zoom in', 'view.zoomIn')} disabled={!hasView} onClick={() => useView.getState().zoomBy(ZOOM_STEP, playheadAnchor())}>
          <ZoomIn {...ICON} />
        </TBtn>
        <TBtn label="Zoom out" title={tip('Zoom out', 'view.zoomOut')} disabled={!hasView} onClick={() => useView.getState().zoomBy(1 / ZOOM_STEP, playheadAnchor())}>
          <ZoomOut {...ICON} />
        </TBtn>
        <TBtn
          label="Zoom to selection"
          title="Zoom to selection"
          disabled={!hasView || !hasSelection}
          onClick={() => {
            const sel = useView.getState().selection;
            if (sel) useView.getState().zoomToRange(sel);
          }}
        >
          <Scan {...ICON} />
        </TBtn>
        <TBtn label="Zoom out full" title={tip('Zoom out full', 'view.zoomFull')} disabled={!hasView} onClick={() => useView.getState().zoomFull()}>
          <UnfoldHorizontal {...ICON} />
        </TBtn>
      </div>
    </div>
  );
}
