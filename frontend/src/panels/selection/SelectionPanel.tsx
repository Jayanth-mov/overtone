/**
 * Selection/View: start, end and duration of the selection and of the visible
 * range, in the current time format (decimal or bars and beats). Values are
 * editable in place: click, type, Enter (Tab moves on, Esc cancels).
 * Reads and writes useView. With no selection, Start/End show the playhead and
 * editing them moves it, like Audition.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import clsx from 'clsx';
import '../../shell/panels.css';
import { engine } from '../../audio/engine';
import { useEngineState, usePlayheadTime } from '../../audio/hooks';
import { selectSelectedScore, selectSelectedSong, useLibrary } from '../../state/library';
import { selectVisibleRange, useView } from '../../state/view';
import { runCommandOr } from '../../shell/commands';
import { openContextMenu } from '../../shell/menus/menuStore';
import { formatHint, formatLength, formatPosition, musicalClock, parseLength, parsePosition } from '../../shell/timefmt';

type FieldId = 'selStart' | 'selEnd' | 'selDur' | 'viewStart' | 'viewEnd' | 'viewDur';
const ORDER: FieldId[] = ['selStart', 'selEnd', 'selDur', 'viewStart', 'viewEnd', 'viewDur'];

export default function SelectionPanel() {
  const selection = useView((s) => s.selection);
  const rawViewStart = useView((s) => s.viewStart);
  const rawViewEnd = useView((s) => s.viewEnd);
  const viewDuration = useView((s) => s.duration);
  const timeFormat = useView((s) => s.timeFormat);
  const song = useLibrary(selectSelectedSong);
  const score = useLibrary(selectSelectedScore);
  const engineDuration = useEngineState((s) => s.duration);
  const playhead = usePlayheadTime(15);
  const clock = useMemo(() => musicalClock(score), [score]);
  const duration = viewDuration || song?.duration_s || engineDuration || 0;
  const hasSong = !!song;
  // An unset view (end <= start) means "the whole song", as in the editor.
  const visible = selectVisibleRange({ viewStart: rawViewStart, viewEnd: rawViewEnd, duration });
  const viewStart = visible.start;
  const effViewEnd = visible.end;

  const [editing, setEditing] = useState<{ id: FieldId; text: string; invalid: boolean } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Latest edit state for blur handling (an input can blur while it is being replaced).
  const editingRef = useRef(editing);
  editingRef.current = editing;

  // Focus and select when the edited field changes (not on every keystroke).
  const editingId = editing?.id;
  useEffect(() => {
    if (editingId) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editingId]);

  const clampT = (t: number) => Math.min(Math.max(0, t), duration > 0 ? duration : Number.POSITIVE_INFINITY);

  const values: Record<FieldId, string> = useMemo(() => {
    if (!hasSong) return { selStart: '—', selEnd: '—', selDur: '—', viewStart: '—', viewEnd: '—', viewDur: '—' };
    const s = selection?.start ?? playhead;
    const e = selection?.end ?? playhead;
    return {
      selStart: formatPosition(s, timeFormat, clock),
      selEnd: formatPosition(e, timeFormat, clock),
      selDur: formatLength(s, e, timeFormat, clock),
      viewStart: formatPosition(viewStart, timeFormat, clock),
      viewEnd: formatPosition(effViewEnd, timeFormat, clock),
      viewDur: formatLength(viewStart, effViewEnd, timeFormat, clock),
    };
  }, [hasSong, selection, playhead, timeFormat, clock, viewStart, effViewEnd]);

  /** Apply a typed value; returns false when it is invalid. */
  const apply = (id: FieldId, text: string): boolean => {
    const view = useView.getState();
    const isLength = id === 'selDur' || id === 'viewDur';
    const anchor = id === 'selDur' ? (selection?.start ?? engine.getTime()) : viewStart;
    const v = isLength ? parseLength(text, timeFormat, clock, anchor) : parsePosition(text, timeFormat, clock);
    if (v === null || !Number.isFinite(v)) return false;
    switch (id) {
      case 'selStart':
      case 'selEnd': {
        const t = clampT(v);
        if (!selection) {
          engine.seek(t);
          return true;
        }
        const next = id === 'selStart' ? { start: t, end: selection.end } : { start: selection.start, end: t };
        if (next.end <= next.start) return false;
        view.setSelection(next);
        return true;
      }
      case 'selDur': {
        if (v <= 0) return false;
        view.setSelection({ start: anchor, end: clampT(anchor + v) });
        return true;
      }
      case 'viewStart': {
        const t = clampT(v);
        if (t >= effViewEnd) return false;
        view.setView(t, effViewEnd);
        return true;
      }
      case 'viewEnd': {
        const t = clampT(v);
        if (t <= viewStart) return false;
        view.setView(viewStart, t);
        return true;
      }
      case 'viewDur': {
        if (v <= 0) return false;
        view.setView(viewStart, clampT(viewStart + v));
        return true;
      }
    }
  };

  const startEdit = (id: FieldId) => {
    if (!hasSong) return;
    setEditing({ id, text: values[id], invalid: false });
  };

  const finish = (move: 0 | 1 | -1) => {
    if (!editing) return;
    if (!apply(editing.id, editing.text)) {
      setEditing({ ...editing, invalid: true });
      return;
    }
    if (move === 0) setEditing(null);
    else {
      const next = ORDER[(ORDER.indexOf(editing.id) + move + ORDER.length) % ORDER.length];
      setEditing({ id: next, text: valuesAfterApply(next), invalid: false });
    }
  };

  // After applying, the store has changed; read fresh values for the next field.
  const valuesAfterApply = (id: FieldId): string => {
    const v = useView.getState();
    const s = v.selection?.start ?? engine.getTime();
    const e = v.selection?.end ?? engine.getTime();
    const vis = selectVisibleRange({ viewStart: v.viewStart, viewEnd: v.viewEnd, duration: v.duration || duration });
    switch (id) {
      case 'selStart':
        return formatPosition(s, timeFormat, clock);
      case 'selEnd':
        return formatPosition(e, timeFormat, clock);
      case 'selDur':
        return formatLength(s, e, timeFormat, clock);
      case 'viewStart':
        return formatPosition(vis.start, timeFormat, clock);
      case 'viewEnd':
        return formatPosition(vis.end, timeFormat, clock);
      default:
        return formatLength(vis.start, vis.end, timeFormat, clock);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(0);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      finish(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setEditing(null);
    }
  };

  const field = (id: FieldId, label: string) =>
    editing?.id === id ? (
      <input
        ref={inputRef}
        className={clsx('ot-time-field', { 'is-invalid': editing.invalid })}
        aria-label={label}
        aria-invalid={editing.invalid || undefined}
        title={editing.invalid ? `Not a valid value. Use ${formatHint(timeFormat, clock)}.` : formatHint(timeFormat, clock)}
        value={editing.text}
        spellCheck={false}
        onChange={(e) => setEditing({ id, text: e.target.value, invalid: false })}
        onKeyDown={onKeyDown}
        onBlur={() => {
          // Clicking away commits a valid value and drops an invalid one.
          const cur = editingRef.current;
          if (!cur || cur.id !== id) return;
          apply(cur.id, cur.text);
          setEditing(null);
        }}
      />
    ) : (
      <button
        type="button"
        className="ot-time-field"
        aria-label={`${label}: ${values[id]}`}
        data-field={id}
        disabled={!hasSong}
        onClick={() => startEdit(id)}
      >
        {values[id]}
      </button>
    );

  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    const view = useView.getState();
    openContextMenu({
      x: e.clientX,
      y: e.clientY,
      label: 'Selection/View',
      items: [
        { key: 'time', label: 'Decimal (m:ss.mmm)', checked: timeFormat === 'time', run: () => view.setTimeFormat('time') },
        {
          key: 'bars',
          label: 'Bars and Beats',
          checked: timeFormat === 'bars',
          disabled: !clock,
          run: () => view.setTimeFormat('bars'),
        },
        { type: 'separator', key: 's1' },
        {
          key: 'all',
          label: 'Select Entire Song',
          disabled: !hasSong || duration <= 0,
          run: () => runCommandOr('view.selectAll', () => view.setSelection({ start: 0, end: duration })),
        },
        {
          key: 'none',
          label: 'Clear Selection',
          disabled: !selection,
          run: () => runCommandOr('view.selectNone', () => view.setSelection(null)),
        },
        {
          key: 'zoom',
          label: 'Zoom Out Full',
          disabled: !hasSong || duration <= 0,
          run: () => runCommandOr('view.zoomFull', () => view.setView(0, duration)),
        },
      ],
    });
  };

  return (
    <div className="ot-panel" data-testid="selection-panel" onContextMenu={onContextMenu}>
      <div className="ot-selview">
        <span />
        <span className="ot-selview-head">Start</span>
        <span className="ot-selview-head">End</span>
        <span className="ot-selview-head">Duration</span>
        <span className="ot-selview-label">Selection</span>
        {field('selStart', 'Selection start')}
        {field('selEnd', 'Selection end')}
        {field('selDur', 'Selection duration')}
        <span className="ot-selview-label">View</span>
        {field('viewStart', 'View start')}
        {field('viewEnd', 'View end')}
        {field('viewDur', 'View duration')}
      </div>
      {timeFormat === 'bars' && !clock && hasSong && (
        <div className="ot-selview-foot">Bars and beats appear once the beat grid is analysed.</div>
      )}
    </div>
  );
}
