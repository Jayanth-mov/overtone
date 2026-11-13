/**
 * Markers: the song's sections and chords as a list with start time (in the
 * current time format), bar number and length. Click seeks the audio engine;
 * double-click also selects the marker's range. While playing, the current
 * section and chord are highlighted (and kept in view when following).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { Flag, ListMusic, LoaderCircle, Music2 } from 'lucide-react';
import '../../shell/panels.css';
import { engine } from '../../audio/engine';
import { subscribeFrame, useEngineState } from '../../audio/hooks';
import { selectSelectedScore, selectSelectedSong, useLibrary } from '../../state/library';
import { useView } from '../../state/view';
import { isBusy, songProgress } from '../../shell/songStatus';
import { formatLength, formatPosition, musicalClock } from '../../shell/timefmt';
import { EmptyState, scrollIntoViewWithin } from '../../shell/ui';
import { currentMarkerIndex, markerRows, type MarkerFilter as Filter, type MarkerRow } from './markerRows';

export default function MarkersPanel() {
  const song = useLibrary(selectSelectedSong);
  const score = useLibrary(selectSelectedScore);
  const timeFormat = useView((s) => s.timeFormat);
  const playing = useEngineState((s) => s.playing);
  const [filter, setFilter] = useState<Filter>('all');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [current, setCurrent] = useState<{ section: string | null; chord: string | null }>({ section: null, chord: null });
  const bodyRef = useRef<HTMLDivElement>(null);

  const clock = useMemo(() => musicalClock(score), [score]);
  const rows = useMemo(() => (score ? markerRows(score, clock, filter) : []), [score, clock, filter]);

  // Track the current section/chord from the engine clock while playing.
  useEffect(() => {
    if (!playing || rows.length === 0) {
      setCurrent({ section: null, chord: null });
      return;
    }
    let last = '';
    return subscribeFrame((t) => {
      const si = currentMarkerIndex(rows, 'section', t);
      const ci = currentMarkerIndex(rows, 'chord', t);
      const section = si >= 0 ? rows[si].key : null;
      const chord = ci >= 0 ? rows[ci].key : null;
      const sig = `${section}|${chord}`;
      if (sig === last) return;
      last = sig;
      setCurrent({ section, chord });
      if (useView.getState().followPlayhead) {
        const key = filter === 'sections' ? section : (chord ?? section);
        if (key) scrollIntoViewWithin(bodyRef.current, bodyRef.current?.querySelector(`[data-key="${key}"]`));
      }
    });
  }, [playing, rows, filter]);

  useEffect(() => setSelectedKey(null), [score]);

  if (!song) {
    return (
      <div className="ot-panel" data-testid="markers-panel">
        <EmptyState icon={<ListMusic size={22} strokeWidth={1.4} />} title="No song open">
          Sections and chords of the open song appear here.
        </EmptyState>
      </div>
    );
  }
  if (!score) {
    const busy = isBusy(song);
    return (
      <div className="ot-panel" data-testid="markers-panel">
        <EmptyState
          icon={busy ? <LoaderCircle size={20} className="ot-spin" /> : <ListMusic size={22} strokeWidth={1.4} />}
          title={busy ? 'Analysing…' : 'No markers yet'}
        >
          {busy
            ? `Sections and chords appear as soon as they are detected (${songProgress(song).label}).`
            : 'This song has no lead sheet yet. Re-run the analysis from the History panel.'}
        </EmptyState>
      </div>
    );
  }

  const seek = (row: MarkerRow) => {
    setSelectedKey(row.key);
    engine.seek(row.start);
  };

  const sectionCount = score.sections.length;
  const chordCount = score.chords.filter((c) => c.symbol !== 'N.C.').length;

  return (
    <div className="ot-panel" data-testid="markers-panel">
      <div className="ot-panel-toolbar">
        <div className="ot-seg" role="radiogroup" aria-label="Show">
          {(['all', 'sections', 'chords'] as Filter[]).map((f) => (
            <button
              key={f}
              type="button"
              role="radio"
              aria-checked={filter === f}
              className={clsx({ 'is-active': filter === f })}
              onClick={() => setFilter(f)}
            >
              {f === 'all' ? 'All' : f === 'sections' ? 'Sections' : 'Chords'}
            </button>
          ))}
        </div>
        <span className="ot-spacer" />
        <span className="ot-dim ot-markers-count" title={`${sectionCount} sections · ${chordCount} chords`}>
          {sectionCount} sections · {chordCount} chords
        </span>
      </div>
      <div className="ot-panel-body" ref={bodyRef}>
        <table className="ot-table ot-markers-table">
          <colgroup>
            <col />
            <col style={{ width: timeFormat === 'bars' ? 84 : 78 }} />
            <col style={{ width: 40 }} />
            <col style={{ width: timeFormat === 'bars' ? 70 : 74 }} />
          </colgroup>
          <thead>
            <tr>
              <th>Name</th>
              <th className="is-num">Start</th>
              <th className="is-num">Bar</th>
              <th className="is-num">Length</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const isCurrent = r.key === current.section || r.key === current.chord;
              return (
                <tr
                  key={r.key}
                  data-key={r.key}
                  className={clsx(`is-${r.kind}`, { 'is-current': isCurrent, 'is-selected': r.key === selectedKey && !isCurrent })}
                  onClick={() => seek(r)}
                  onDoubleClick={() => {
                    seek(r);
                    useView.getState().setSelection({ start: r.start, end: r.end });
                  }}
                  title={r.kind === 'section' ? 'Click to jump · double-click to select' : undefined}
                >
                  <td>
                    <div className={clsx('ot-marker-name', `is-${r.kind}`)}>
                      {r.kind === 'section' ? <Flag size={11} /> : <Music2 size={11} />}
                      <span>{r.label}</span>
                      {r.confidence !== undefined && r.confidence < 0.5 && (
                        <span className="ot-marker-conf" title={`Low confidence (${Math.round(r.confidence * 100)}%)`}>
                          ?
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="is-num">{formatPosition(r.start, timeFormat, clock)}</td>
                  <td className="is-num">{r.bar}</td>
                  <td className="is-num ot-dim">{formatLength(r.start, r.end, timeFormat, clock)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
