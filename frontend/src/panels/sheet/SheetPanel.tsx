/**
 * Sheet panel: the current interpretation as notation/tab (alphaTab), with a
 * cursor that follows the audio engine's clock, click-to-seek and
 * auto-scroll. alphaTab's own player is never used (it cannot mix with our
 * audio); the cursor is drawn from alphaTab's bounds lookup and the score's
 * tempo map.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertTriangle,
  Columns3,
  Crosshair,
  FileText,
  LoaderCircle,
  Minus,
  Music,
  Plus,
} from 'lucide-react';
import { engine } from '../../audio/engine';
import { subscribeFrame, useEngineState } from '../../audio/hooks';
import { buildTimeMap } from '../../score/timemap';
import { describeArrangement, keyName, toAlphaTex } from '../../score/interpret';
import { useArrangement } from '../../score/interpret/useArrangement';
import { SHEET_ZOOM_LIMITS, useInterpretation, type NotationStyle, type SheetLayout } from '../../state/interpretation';
import { IconButton, PanelMessage, Segmented } from '../interpretation/controls';
import { cursorAt, followScroll, tickForBeat, type SheetGeometry } from './cursor';
import { SheetView, texKey } from './sheetView';
import './SheetPanel.css';

const RENDER_DEBOUNCE_MS = 140;

export default function SheetPanel() {
  const { song, score, arrangement, error: arrangeError } = useArrangement();
  const prefs = useInterpretation(
    useShallow((s) => ({
      zoom: s.sheetZoom,
      layout: s.sheetLayout,
      follow: s.follow,
      notation: s.notation,
      showLyrics: s.showLyrics,
      showChords: s.showChords,
      instrument: s.instrument,
      set: s.set,
    })),
  );
  const playing = useEngineState((s) => s.playing);

  const scrollRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<SheetView | null>(null);
  const geometryRef = useRef<SheetGeometry>({ bars: [], width: 0, height: 0 });
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [rendered, setRendered] = useState<{ bars: number; ms: number; key: string | null } | null>(null);

  const tex = useMemo(
    () =>
      arrangement
        ? toAlphaTex(arrangement, {
            showLyrics: prefs.showLyrics,
            showChords: prefs.showChords,
            // The song record carries renames; the score keeps the title it was built with.
            title: song?.title || arrangement.title || '',
            artist: song?.artist ?? null,
          })
        : null,
    [arrangement, prefs.showLyrics, prefs.showChords, song?.title, song?.artist],
  );

  const timeMap = useMemo(() => (score ? buildTimeMap(score) : null), [score]);
  const stateRef = useRef({ score, timeMap, layout: prefs.layout, follow: prefs.follow });
  stateRef.current = { score, timeMap, layout: prefs.layout, follow: prefs.follow };

  // Create alphaTab once per mount. While the panel is a background tab its
  // container has no width; SheetView draws once it is shown (see RedrawWhenShown).
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const initial = useInterpretation.getState();
    const view = new SheetView(
      host,
      { zoom: initial.sheetZoom, layout: initial.sheetLayout, scrollElement: scrollRef.current },
      {
        onRenderStart: () => setRendering(true),
        onRenderDone: (geometry, ms, key) => {
          geometryRef.current = geometry;
          setRendering(false);
          setRenderError(null);
          setRendered({ bars: geometry.bars.filter(Boolean).length, ms, key });
        },
        onError: (msg) => {
          setRendering(false);
          setRenderError(msg);
        },
        onBeatClick: (barIndex, playbackStart) => {
          const { score: sc, timeMap: tm } = stateRef.current;
          if (!sc || !tm) return;
          const tick = tickForBeat(sc.bars, barIndex, playbackStart);
          if (tick !== null) engine.seek(tm.tickToSeconds(tick));
        },
      },
    );
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
      geometryRef.current = { bars: [], width: 0, height: 0 };
    };
  }, []);

  // Re-render (debounced) when the notation changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !tex) return;
    const id = window.setTimeout(() => {
      const err = view.render(tex);
      setRenderError(err);
    }, RENDER_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [tex]);

  // Zoom and layout.
  useEffect(() => {
    const id = window.setTimeout(() => viewRef.current?.setDisplay({ zoom: prefs.zoom, layout: prefs.layout }), 60);
    return () => window.clearTimeout(id);
  }, [prefs.zoom, prefs.layout]);

  // Cursor: follows the engine clock every frame. Auto-scroll keeps it in view
  // while playing, and after a seek made while paused (the bar changes on the
  // same layout); a re-layout alone never scrolls, so reading ahead is not interrupted.
  useEffect(() => {
    let lastBox = '';
    let lastScroll = { top: -1, left: -1, at: 0 };
    let lastBar = -1;
    let lastGeometry: SheetGeometry | null = null;
    return subscribeFrame((t, now) => {
      const { score: sc, timeMap: tm, layout, follow } = stateRef.current;
      const bar = barRef.current;
      const line = lineRef.current;
      if (!bar || !line) return;
      const geometry = geometryRef.current;
      const pos = sc && tm ? cursorAt(geometry, sc.bars, tm, t) : null;
      if (!pos) {
        bar.style.display = 'none';
        line.style.display = 'none';
        lastBar = -1;
        return;
      }
      const seeked = lastGeometry === geometry && lastBar >= 0 && pos.bar !== lastBar;
      lastBar = pos.bar;
      lastGeometry = geometry;
      bar.style.display = 'block';
      line.style.display = 'block';
      // The box changes with the bar and with every re-layout (zoom, resize, new notation).
      const boxKey = `${pos.box.x},${pos.box.y},${pos.box.w},${pos.box.h}`;
      if (boxKey !== lastBox) {
        bar.style.transform = `translate(${pos.box.x}px, ${pos.box.y}px)`;
        bar.style.width = `${pos.box.w}px`;
        bar.style.height = `${pos.box.h}px`;
        lastBox = boxKey;
      }
      line.style.transform = `translate(${pos.x - 1}px, ${pos.box.y}px)`;
      line.style.height = `${pos.box.h}px`;
      const scroller = scrollRef.current;
      const playing = engine.isPlaying();
      if (follow && scroller && (playing || seeked)) {
        const target = followScroll(
          pos,
          { scrollTop: scroller.scrollTop, scrollLeft: scroller.scrollLeft, height: scroller.clientHeight, width: scroller.clientWidth },
          layout,
          playing ? 'play' : 'seek',
        );
        // Don't restart a smooth scroll that is already heading to the same place.
        const same =
          target &&
          Math.abs((target.top ?? -1) - lastScroll.top) < 4 &&
          Math.abs((target.left ?? -1) - lastScroll.left) < 4 &&
          now - lastScroll.at < 800;
        if (target && !same) {
          scroller.scrollTo({ ...target, behavior: layout === 'page' ? 'smooth' : 'auto' });
          lastScroll = { top: target.top ?? -1, left: target.left ?? -1, at: now };
        }
      }
    });
  }, []);

  const fretted = prefs.instrument === 'guitar' || prefs.instrument === 'bass';
  const notationOptions: { value: NotationStyle; label: string; title: string; disabled?: boolean }[] = [
    { value: 'standard', label: 'Standard', title: 'Standard notation' },
    { value: 'tab', label: 'Tab', title: fretted ? 'Tablature' : 'Tab is for guitar and bass', disabled: !fretted },
    { value: 'both', label: 'Both', title: fretted ? 'Notation and tab' : 'Tab is for guitar and bass', disabled: !fretted },
  ];
  const layoutOptions: { value: SheetLayout; label: ReactNode; title: string }[] = [
    { value: 'page', label: <FileText size={13} />, title: 'Page layout' },
    { value: 'horizontal', label: <Columns3 size={13} />, title: 'Horizontal (one long line)' },
  ];
  const zoomStep = (d: number) => prefs.set({ sheetZoom: Math.round((prefs.zoom + d) * 10) / 10 });

  const warnings = arrangement?.warnings ?? [];
  const label = arrangement ? `${describeArrangement(arrangement)} · ${keyName(arrangement.key)}` : '';

  let message: ReactNode = null;
  if (!song) {
    message = (
      <PanelMessage icon={<Music size={28} />} title="No song selected">
        Pick a song in Files to see its sheet music.
      </PanelMessage>
    );
  } else if (!score) {
    message = (
      <PanelMessage icon={<Music size={28} />} title="No score yet">
        The sheet appears once the pipeline has built the score for “{song.title}”.
      </PanelMessage>
    );
  } else if (arrangeError || renderError) {
    message = (
      <PanelMessage icon={<AlertTriangle size={28} />} title="This arrangement could not be drawn" tone="error">
        {arrangeError ?? renderError}
      </PanelMessage>
    );
  }

  return (
    <div
      className="ot-sheet"
      data-testid="sheet-panel"
      data-request-key={tex ? texKey(tex) : ''}
      data-render-key={rendered?.key ?? ''}
    >
      <div className="ot-sheet-toolbar">
        <span className="ot-sheet-label" title={label} data-testid="sheet-label">
          {label || 'Sheet'}
        </span>
        <span className="ot-sheet-spacer" />
        <Segmented
          size="sm"
          ariaLabel="Notation"
          value={fretted ? prefs.notation : 'standard'}
          options={notationOptions}
          onChange={(v) => prefs.set({ notation: v })}
          testId="sheet-notation"
        />
        <Segmented size="sm" ariaLabel="Layout" value={prefs.layout} options={layoutOptions} onChange={(v) => prefs.set({ sheetLayout: v })} />
        <span className="ot-sheet-zoom">
          <IconButton title="Zoom out" onClick={() => zoomStep(-SHEET_ZOOM_LIMITS.step)} disabled={prefs.zoom <= SHEET_ZOOM_LIMITS.min}>
            <Minus size={13} />
          </IconButton>
          <button
            type="button"
            className="ot-sheet-zoom-value"
            title="Reset zoom"
            onClick={() => prefs.set({ sheetZoom: 1 })}
            data-testid="sheet-zoom"
          >
            {Math.round(prefs.zoom * 100)}%
          </button>
          <IconButton title="Zoom in" onClick={() => zoomStep(SHEET_ZOOM_LIMITS.step)} disabled={prefs.zoom >= SHEET_ZOOM_LIMITS.max}>
            <Plus size={13} />
          </IconButton>
        </span>
        <IconButton title="Follow playback" active={prefs.follow} onClick={() => prefs.set({ follow: !prefs.follow })}>
          <Crosshair size={13} />
        </IconButton>
        <span className="ot-sheet-status" data-testid="sheet-status">
          {rendering ? (
            <LoaderCircle size={13} className="ot-spin" aria-label="Rendering" />
          ) : rendered ? (
            `${rendered.bars} bars`
          ) : null}
        </span>
        {warnings.length > 0 && (
          <span className="ot-sheet-warn" title={warnings.join('\n')} data-testid="sheet-warnings">
            <AlertTriangle size={13} /> {warnings.length}
          </span>
        )}
      </div>
      <div className={`ot-sheet-scroll ${playing ? 'is-playing' : ''}`} ref={scrollRef} data-testid="sheet-scroll">
        <div className="ot-sheet-page" style={{ visibility: message ? 'hidden' : 'visible' }}>
          <div className="ot-sheet-host" ref={hostRef} data-testid="sheet-host" />
          <div className="ot-sheet-overlay" aria-hidden>
            <div className="ot-sheet-bar" ref={barRef} data-testid="sheet-bar-highlight" />
            <div className="ot-sheet-cursor" ref={lineRef} data-testid="sheet-cursor" />
          </div>
        </div>
      </div>
      {message}
    </div>
  );
}
