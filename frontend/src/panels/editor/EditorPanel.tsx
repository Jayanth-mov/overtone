/**
 * Editor panel (spec §7.1–7.2): overview navigator, time ruler, musical lanes,
 * the stereo waveform + spectral display of the mix or the multitrack stems,
 * and the transport strip.
 *
 * Rendering model: canvases redraw only when something they show changes (view
 * window, data, toggles); the playhead, timecode and meters move every frame
 * through subscribeFrame without React re-renders.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { AudioWaveform, CircleAlert } from 'lucide-react';
import { useEngineState } from '../../audio/hooks';
import { selectSelectedScore, selectSelectedSong, useLibrary } from '../../state/library';
import { useView } from '../../state/view';
import type { Song } from '../../score/types';
import { installEditorCommands } from '../../editor/commands';
import { mixVersion, stemsVersion, usePeaks, usePeaksMany } from '../../editor/data';
import { claimEditorFocus } from '../../editor/focus';
import { useFollowPlayhead } from '../../editor/follow';
import { layoutHeader, LANE_TITLE, type HeaderLayout } from '../../editor/lanes';
import { getPalette, stemColor } from '../../editor/palette';
import type { PeakData } from '../../editor/peaks';
import { editorScoreData, type EditorScoreData } from '../../editor/scoreData';
import { useTimelinePointer } from '../../editor/useTimelinePointer';
import { MultitrackView, orderStems, TRACK_HEADER_W } from './MultitrackView';
import { HScrollbar, Overview, TimelineHeader, TimeOverlay } from './Timeline';
import { keepFocus, TransportStrip } from './TransportStrip';
import { WaveformView } from './WaveformView';
import './editor.css';

// After the current module graph has run, so commands other modules register at load
// (the audio module's transport commands) are known when shortcuts are assigned.
queueMicrotask(() => installEditorCommands());

/** Width of the dB / Hz scale at the right of the waveform and spectral display. */
export const SCALE_W = 46;

/** Root props shared by every editor state: focusable, and a click inside takes keyboard focus. */
const rootProps = {
  tabIndex: -1,
  onPointerDownCapture: (e: ReactPointerEvent<HTMLDivElement>) => claimEditorFocus(e.currentTarget, e.target),
} as const;

/**
 * A trackpad pinch arrives as Ctrl+wheel; unless cancelled, the browser zooms the
 * whole page. The time area and the overview turn it into a timeline zoom; this
 * keeps it from zooming the page anywhere else in the panel (transport strip,
 * scrollbar, empty states). React's onWheel is passive, hence a native listener.
 */
function useNoPageZoom(el: HTMLElement | null) {
  useEffect(() => {
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) e.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [el]);
}

export default function EditorPanel() {
  const song = useLibrary(selectSelectedSong);
  const score = useLibrary(selectSelectedScore);
  const songId = song?.id ?? null;
  const hasScore = !!song?.has_score;
  const scoreLoading = useLibrary((s) => !!(songId && s.scoreLoading[songId]));

  // Fetch the score if the library has not yet (it normally does on selection).
  useEffect(() => {
    if (songId && hasScore && useLibrary.getState().scores[songId] === undefined) {
      void useLibrary.getState().loadScore(songId);
    }
  }, [songId, hasScore]);

  // The view store resets itself when the selected song changes (editor/viewSync.ts);
  // here the duration is refined from the engine or the peaks when the record lacks it.
  const ingestDone = song?.stages?.ingest?.status === 'done';
  const mixV = mixVersion(song);
  const mix = usePeaks(ingestDone ? songId : null, 'mix', mixV);
  const engineDuration = useEngineState((s) => (s.songId === songId ? s.duration : 0));
  const duration =
    song && song.duration_s > 0 ? song.duration_s : engineDuration > 0 ? engineDuration : (mix.data?.duration ?? 0);

  useEffect(() => {
    useView.getState().setDuration(ingestDone ? duration : 0);
  }, [songId, duration, ingestDone]);

  useFollowPlayhead(ingestDone && duration > 0);

  const data = useMemo(() => editorScoreData(score), [score]);

  if (!song) {
    return (
      <EditorFrame song={null} data={null}>
        <EmptyMessage
          icon={<AudioWaveform size={28} strokeWidth={1.5} />}
          title="No song open"
          detail="Import a song in the Files panel (⌘I) or drop an audio file there. Its waveform, spectrum, stems, chords and lyrics appear here."
        />
      </EditorFrame>
    );
  }
  if (!ingestDone || !mixV) {
    return (
      <EditorFrame song={song} data={null}>
        <IngestMessage song={song} />
      </EditorFrame>
    );
  }
  return (
    <EditorWorkspace
      song={song}
      mix={mix}
      mixVersion={mixV}
      data={data}
      duration={duration}
      scoreLoading={scoreLoading}
    />
  );
}

/** The panel chrome shown without a playable song: empty body + disabled transport. */
function EditorFrame({ song, data, children }: { song: Song | null; data: EditorScoreData | null; children: ReactNode }) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useNoPageZoom(root);
  return (
    <div ref={setRoot} className="ot-ed" {...rootProps} data-testid="editor" data-state={song ? 'preparing' : 'empty'}>
      <div className="ot-ed-overview ot-ed-overview-empty" />
      <div className="ot-ed-empty">{children}</div>
      <TransportStrip song={song} data={data} enabled={false} />
    </div>
  );
}

function EmptyMessage({ icon, title, detail, children }: { icon: ReactNode; title: string; detail?: string; children?: ReactNode }) {
  return (
    <div className="ot-ed-empty-card">
      <div className="ot-ed-empty-icon">{icon}</div>
      <div className="ot-ed-empty-title">{title}</div>
      {detail && <div className="ot-ed-empty-detail">{detail}</div>}
      {children}
    </div>
  );
}

function IngestMessage({ song }: { song: Song }) {
  const st = song.stages?.ingest;
  if (st?.status === 'error' || song.status === 'error') {
    return (
      <EmptyMessage
        icon={<CircleAlert size={28} strokeWidth={1.5} />}
        title={`Could not import “${song.title}”`}
        detail={st?.error ?? 'The file could not be decoded.'}
      >
        <button
          type="button"
          className="ot-ed-textbtn"
          onClick={() => void useLibrary.getState().reprocess(song.id, ['ingest'], true).catch(() => {})}
        >
          Try again
        </button>
      </EmptyMessage>
    );
  }
  const pct = Math.round((st?.progress ?? 0) * 100);
  return (
    <EmptyMessage
      icon={<AudioWaveform size={28} strokeWidth={1.5} />}
      title={`Preparing “${song.title}”`}
      detail={st?.status === 'running' ? (st.message ?? 'Decoding audio and computing the waveform…') : 'Waiting in the queue…'}
    >
      <div className="ot-ed-progress is-wide" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <div style={{ width: `${pct}%` }} />
      </div>
    </EmptyMessage>
  );
}

function EditorWorkspace({
  song,
  mix,
  mixVersion: mixV,
  data,
  duration,
  scoreLoading,
}: {
  song: Song;
  mix: ReturnType<typeof usePeaks>;
  mixVersion: string;
  data: EditorScoreData | null;
  duration: number;
  scoreLoading: boolean;
}) {
  const mode = useView((s) => s.mode);
  const showLanes = useView((s) => s.showLanes);
  const layout = useMemo<HeaderLayout>(
    () =>
      layoutHeader(showLanes, {
        sections: !!data?.sections.length,
        chords: !!data?.chords.length,
        lyrics: !!data?.words.length,
      }),
    [showLanes, data],
  );
  const [mainEl, setMainEl] = useState<HTMLDivElement | null>(null);
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  useNoPageZoom(rootEl);
  const axisRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const dataRef = useRef(data);
  dataRef.current = data;
  const [gutter, setGutter] = useState(0);
  const onGutterChange = useCallback((px: number) => setGutter((g) => (g === px ? g : px)), []);

  useTimelinePointer({
    root: mainEl,
    axis: axisRef,
    layout: () => layoutRef.current,
    scoreData: () => dataRef.current,
    verticalScroller: () => (useView.getState().mode === 'multitrack' ? scrollerRef.current : null),
    enabled: duration > 0,
  });

  // Overview: the stems' envelopes in multitrack mode once they exist, else the mix.
  const stems = useMemo(() => orderStems(song.stems ?? []), [song.stems]);
  const stemPeaks = usePeaksMany(mode === 'multitrack' ? song.id : null, stems, stemsVersion(song));
  const overviewStems = useMemo(() => {
    if (mode !== 'multitrack' || !stems.length) return null;
    const palette = getPalette();
    const ready = stems
      .map((s, i) => ({ color: stemColor(palette, s), peaks: stemPeaks[i]?.data ?? null }))
      .filter((s): s is { color: string; peaks: PeakData } => s.peaks !== null);
    return ready.length === stems.length ? ready : null;
  }, [mode, stems, stemPeaks]);

  const left = mode === 'multitrack' ? TRACK_HEADER_W : 0;
  const right = mode === 'multitrack' ? gutter : SCALE_W;
  const style = { '--ed-left': `${left}px`, '--ed-right': `${right}px` } as CSSProperties;

  return (
    <div ref={setRootEl} className="ot-ed" {...rootProps} style={style} data-testid="editor" data-state="ready" data-mode={mode}>
      <Overview duration={duration} mix={mix.data} stems={overviewStems} />
      <div id="ot-editor-main" ref={setMainEl} className="ot-ed-main">
        <div className="ot-ed-head" style={{ height: layout.height }}>
          {mode === 'multitrack' && (
            <div className="ot-ed-head-left" data-timeline-ignore>
              <div className="ot-ed-head-label is-ruler" style={{ height: layout.rulerHeight }}>
                <TimeFormatToggle />
                <span className="ot-ed-head-title">Tracks</span>
              </div>
              {layout.lanes.map((l) => (
                <div key={l.id} className="ot-ed-head-label" style={{ height: l.height }}>
                  {LANE_TITLE[l.id]}
                </div>
              ))}
            </div>
          )}
          <div ref={axisRef} className="ot-ed-axis ot-ed-canvas-wrap" data-testid="editor-ruler">
            <TimelineHeader layout={layout} data={data} />
          </div>
          <div className="ot-ed-head-right" data-timeline-ignore>
            {mode === 'waveform' && (
              <>
                <div className="ot-ed-head-label is-ruler" style={{ height: layout.rulerHeight }}>
                  <TimeFormatToggle />
                </div>
                {layout.lanes.map((l) => (
                  <div key={l.id} className="ot-ed-head-label is-compact" style={{ height: l.height }} title={LANE_TITLE[l.id]}>
                    {LANE_TITLE[l.id]}
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
        {scoreLoading && layout.lanes.length === 0 && <div className="ot-ed-hint">Loading the score…</div>}
        <div className="ot-ed-body">
          {mode === 'waveform' ? (
            <WaveformView songId={song.id} mixVersion={mixV} peaks={mix} data={data} />
          ) : (
            <MultitrackView
              song={song}
              mixPeaks={mix}
              data={data}
              duration={duration}
              scrollerRef={scrollerRef}
              onGutterChange={onGutterChange}
            />
          )}
        </div>
        <TimeOverlay rulerHeight={layout.rulerHeight} />
      </div>
      <HScrollbar />
      <TransportStrip song={song} data={data} enabled={duration > 0} />
    </div>
  );
}

/** Small "hms / bars" switch in the corner of the ruler. */
function TimeFormatToggle() {
  const format = useView((s) => s.timeFormat);
  return (
    <button
      type="button"
      className="ot-ed-fmt"
      onMouseDown={keepFocus}
      title={format === 'time' ? 'Ruler shows minutes:seconds. Click for bars & beats.' : 'Ruler shows bars & beats. Click for minutes:seconds.'}
      onClick={() => useView.getState().toggleTimeFormat()}
    >
      {format === 'time' ? 'hms' : 'bars'}
    </button>
  );
}
