/**
 * Chords & Lyrics panel: a chord chart of the current interpretation.
 * Sections as headings, chords above the syllables where they change
 * (transposed, capo shapes on guitar), chord-only rows for instrumental bars,
 * a diagram strip for every chord, the current line lit and kept in view
 * during playback, click-to-seek, a font-size control and ChordPro export.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ALargeSmall, Crosshair, Download, FileDown, ListMusic, Minus, Plus } from 'lucide-react';
import clsx from 'clsx';
import { api } from '../../api/client';
import { engine } from '../../audio/engine';
import { subscribeFrame } from '../../audio/hooks';
import { buildTimeMap } from '../../score/timemap';
import { keyShortName, prettyChord } from '../../score/interpret';
import { useArrangement } from '../../score/interpret/useArrangement';
import { CHART_FONT_LIMITS, useInterpretation } from '../../state/interpretation';
import { IconButton, PanelMessage } from '../interpretation/controls';
import { buildChart, chartFollowTop, rowAt, type Chart, type ChartRow } from './chart';
import { GuitarDiagram, PianoDiagram } from './diagrams';
import { chordProFile, downloadText, safeFileName } from './exportChordPro';
import './ChordsPanel.css';

/** Width of text relative to the font size (measured once at 100px; layout scales linearly). */
const widthCache = new Map<string, number>();
let measureCtx: CanvasRenderingContext2D | null | undefined;
function relWidth(text: string, bold: boolean): number {
  const key = `${bold ? 'b' : 'n'}${text}`;
  const hit = widthCache.get(key);
  if (hit !== undefined) return hit;
  if (measureCtx === undefined) {
    try {
      measureCtx = document.createElement('canvas').getContext('2d');
    } catch {
      measureCtx = null;
    }
  }
  let w = text.length * (bold ? 0.62 : 0.55);
  if (measureCtx) {
    measureCtx.font = `${bold ? 600 : 400} 100px ${getComputedStyle(document.documentElement).getPropertyValue('--ot-font') || 'sans-serif'}`;
    const m = measureCtx.measureText(text).width;
    if (m > 0) w = m / 100;
  }
  widthCache.set(key, w);
  return w;
}

/** A syllable whose chords are wider than it gets a hyphen bridging the gap to the rest of its word. */
function needsHyphen(text: string, chords: string[]): boolean {
  if (chords.length === 0) return false;
  const chordsW = chords.reduce((a, c) => a + relWidth(c, true) * 0.92, 0) + 0.45 * (chords.length - 1) + 0.35;
  return chordsW > relWidth(text, false) + 0.25;
}

export default function ChordsPanel() {
  const { song, score, arrangement, error } = useArrangement();
  const prefs = useInterpretation(
    useShallow((s) => ({ fontSize: s.chartFontSize, follow: s.follow, instrument: s.instrument, set: s.set })),
  );
  const [showDiagrams, setShowDiagrams] = useState(true);
  const bodyRef = useRef<HTMLDivElement>(null);
  const currentRef = useRef(-1);

  const timeMap = useMemo(() => (score ? buildTimeMap(score) : null), [score]);
  const chart: Chart | null = useMemo(
    () => (score && arrangement && timeMap ? buildChart(score, arrangement, timeMap) : null),
    [score, arrangement, timeMap],
  );
  const followRef = useRef(prefs.follow);
  followRef.current = prefs.follow;

  // Light the current row and keep it in view (DOM only, no re-render per frame).
  // The view follows playback, and seeks made elsewhere while paused; a rebuilt
  // chart (new key, level…) only re-lights the row, so reading ahead is not interrupted.
  useEffect(() => {
    if (!chart) return;
    currentRef.current = -1;
    let firstFrame = true;
    return subscribeFrame((t) => {
      const body = bodyRef.current;
      if (!body) return;
      const idx = rowAt(chart.rows, t);
      const followSeek = !firstFrame;
      firstFrame = false;
      if (idx === currentRef.current) return;
      body.querySelector('.ot-chart-row.is-current')?.classList.remove('is-current');
      currentRef.current = idx;
      if (idx < 0) return;
      const el = body.querySelector<HTMLElement>(`[data-row="${chart.rows[idx].key}"]`);
      if (!el) return;
      el.classList.add('is-current');
      if (followRef.current && (engine.isPlaying() || followSeek)) {
        // Measure in the body's content coordinates (offsetTop would depend on the offset parent).
        const top = el.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
        const target = chartFollowTop(top, el.offsetHeight, body.scrollTop, body.clientHeight);
        if (target !== null) body.scrollTo({ top: target, behavior: 'smooth' });
      }
    });
  }, [chart]);

  const seek = (seconds: number) => engine.seek(Math.max(0, seconds));
  const setFont = (d: number) => prefs.set({ chartFontSize: prefs.fontSize + d });

  const exportAsShown = () => {
    if (!chart || !arrangement || !song) return;
    const file = chordProFile(song, chart, arrangement);
    downloadText(file.name, file.text);
  };

  let message: ReactNode = null;
  if (!song) message = <PanelMessage icon={<ListMusic size={28} />} title="No song selected">Pick a song in Files to see its chord chart.</PanelMessage>;
  else if (!score) message = <PanelMessage icon={<ListMusic size={28} />} title="No score yet">The chart appears once the score for “{song.title}” is built.</PanelMessage>;
  else if (error) message = <PanelMessage title="The chart could not be built" tone="error">{error}</PanelMessage>;
  else if (chart && chart.rows.length === 0) message = <PanelMessage icon={<ListMusic size={28} />} title="Nothing to chart yet">No chords or lyrics were found for this song.</PanelMessage>;

  const isGuitar = arrangement?.settings.instrument === 'guitar';
  const capo = isGuitar ? arrangement!.settings.capo : 0;

  return (
    <div className="ot-chart" data-testid="chords-panel" style={{ ['--ot-chart-font' as string]: `${prefs.fontSize}px` }}>
      <div className="ot-chart-toolbar">
        <span className="ot-chart-info" data-testid="chart-info">
          {arrangement && (
            <>
              <b>{keyShortName(arrangement.key)}</b>
              {isGuitar && <span className="ot-chart-capo">{capo ? `Capo ${capo}` : 'No capo'}</span>}
            </>
          )}
        </span>
        <span className="ot-chart-spacer" />
        <IconButton title="Chord diagrams" active={showDiagrams} onClick={() => setShowDiagrams((v) => !v)}>
          <ListMusic size={13} />
        </IconButton>
        <span className="ot-chart-font" title="Text size">
          <IconButton title="Smaller text" onClick={() => setFont(-CHART_FONT_LIMITS.step)} disabled={prefs.fontSize <= CHART_FONT_LIMITS.min}>
            <Minus size={13} />
          </IconButton>
          <span className="ot-chart-font-value" data-testid="chart-font">
            <ALargeSmall size={13} /> {prefs.fontSize}
          </span>
          <IconButton title="Larger text" onClick={() => setFont(CHART_FONT_LIMITS.step)} disabled={prefs.fontSize >= CHART_FONT_LIMITS.max}>
            <Plus size={13} />
          </IconButton>
        </span>
        <IconButton title="Follow playback" active={prefs.follow} onClick={() => prefs.set({ follow: !prefs.follow })}>
          <Crosshair size={13} />
        </IconButton>
        {song && (
          <a
            className="ot-chart-btn"
            href={api.exportUrl(song.id, 'chordpro')}
            download={`${safeFileName(song.title)}.cho`}
            title="Download ChordPro (song key, from the score)"
            data-testid="chart-export"
          >
            <Download size={13} /> ChordPro
          </a>
        )}
        <IconButton title="Download ChordPro as shown (transposed, capo shapes)" onClick={exportAsShown} disabled={!chart}>
          <FileDown size={13} />
        </IconButton>
      </div>

      {chart && showDiagrams && chart.chords.length > 0 && (
        <div className="ot-chart-strip" data-testid="chord-strip">
          {chart.chords.map((c) =>
            prefs.instrument === 'guitar' && c.diagram ? (
              <GuitarDiagram key={c.name} name={c.name} diagram={c.diagram} />
            ) : prefs.instrument === 'piano' ? (
              <PianoDiagram key={c.name} name={c.name} pcs={c.pcs} />
            ) : (
              <span key={c.name} className="ot-chart-chip">
                {prettyChord(c.name)}
              </span>
            ),
          )}
        </div>
      )}

      <div className="ot-chart-body" ref={bodyRef} data-testid="chart-body">
        {chart?.sections.map((s) => (
          <section key={s.key} className="ot-chart-section">
            {s.label && (
              <h3 className="ot-chart-heading" onClick={() => seek(s.start_s)} title="Play from here">
                {s.label}
              </h3>
            )}
            {s.rows.map((r) => (
              <Row key={r.key} row={r} onSeek={seek} />
            ))}
          </section>
        ))}
      </div>
      {message}
    </div>
  );
}

function Row({ row, onSeek }: { row: ChartRow; onSeek: (s: number) => void }) {
  if (row.kind === 'bars') {
    return (
      <div className="ot-chart-row ot-chart-bars" data-row={row.key} data-testid="chart-row" onClick={() => onSeek(row.start_s)}>
        {row.cells.map((c) => (
          <div
            key={c.bar}
            className="ot-chart-cell"
            onClick={(e) => {
              e.stopPropagation();
              onSeek(c.start_s);
            }}
          >
            <span className="ot-chart-barno">{c.label}</span>
            {c.chords.length > 0 ? (
              c.chords.map((ch) => (
                <span key={ch.tick} className={clsx('ot-chart-chord', ch.name === 'N.C.' && 'is-nc')}>
                  {prettyChord(ch.name)}
                </span>
              ))
            ) : (
              <span className="ot-chart-carry">{c.carry ? '%' : ''}</span>
            )}
          </div>
        ))}
      </div>
    );
  }
  const carryAt = row.carry ? row.tokens.findIndex((t) => !t.gap) : -1;
  return (
    <div className="ot-chart-row ot-chart-line" data-row={row.key} data-testid="chart-row" onClick={() => onSeek(row.start_s)}>
      {row.tokens.map((t, i) => (
        <span key={i} className={clsx('ot-chart-tok', t.join && 'is-joined', t.gap && 'is-gap', t.join && needsHyphen(t.text, t.chords.map((c) => prettyChord(c.name))) && 'is-stretched')}>
          <span className="ot-chart-tok-chords">
            {i === carryAt && row.carry && (
              <span className="ot-chart-chord is-carry" title="Still sounding from before this line" data-testid="chart-carry">
                {prettyChord(row.carry.name)}
              </span>
            )}
            {t.chords.map((c) => (
              <span
                key={c.tick}
                className={clsx('ot-chart-chord', c.name === 'N.C.' && 'is-nc')}
                onClick={(e) => {
                  e.stopPropagation();
                  onSeek(c.start_s);
                }}
              >
                {prettyChord(c.name)}
              </span>
            ))}
          </span>
          <span className="ot-chart-tok-text">{t.gap ? ' ' : t.text}</span>
        </span>
      ))}
    </div>
  );
}
