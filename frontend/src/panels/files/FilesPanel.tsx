/**
 * Files: the song library as a dense, sortable table (name, status with
 * progress, duration, sample rate, channels, size). Selecting a row opens the
 * song; double-click jumps to the editor; right-click for re-run/export/delete.
 * Keyboard: ↑/↓ move, Enter opens the editor, ⌫/Delete deletes.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import clsx from 'clsx';
import {
  ArrowDown,
  ArrowUp,
  CircleAlert,
  CircleCheck,
  Clock,
  FileAudio,
  FolderOpen,
  LoaderCircle,
  RotateCcw,
  Search,
  ServerOff,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import '../../shell/panels.css';
import { formatTime } from '../../score/timemap';
import type { Song } from '../../score/types';
import { useLibrary } from '../../state/library';
import { useUi } from '../../state/ui';
import { formatBytes, formatChannels, formatSampleRate } from '../../shell/format';
import { ACCEPTED_LABEL, openImportDialog } from '../../shell/importer';
import { engineStartHint } from '../../shell/engineHint';
import { openContextMenu } from '../../shell/menus/menuStore';
import { deleteSong, rerunAll, songMenuEntries } from '../../shell/songActions';
import { isBusy, songProgress } from '../../shell/songStatus';
import { EmptyState, ProgressBar, scrollIntoViewWithin } from '../../shell/ui';
import { filterSongs, sortSongs, type SortKey, type SortState } from './sorting';

const SORT_STORAGE = 'overtone.files.sort.v1';

/** Column widths in px; the name column takes the remaining space (at least NAME_MIN). */
const COLUMNS: { key: SortKey; label: string; width?: number; num?: boolean }[] = [
  { key: 'name', label: 'Name' },
  { key: 'status', label: 'Status', width: 112 },
  { key: 'duration', label: 'Duration', width: 72, num: true },
  { key: 'rate', label: 'Sample Rate', width: 84, num: true },
  { key: 'channels', label: 'Channels', width: 64 },
  { key: 'size', label: 'Size', width: 70, num: true },
];
const NAME_MIN = 150;
const TABLE_MIN_WIDTH = NAME_MIN + COLUMNS.reduce((a, c) => a + (c.width ?? 0), 0);

function loadSort(): SortState {
  try {
    const v = JSON.parse(localStorage.getItem(SORT_STORAGE) ?? 'null') as SortState | null;
    if (v && COLUMNS.some((c) => c.key === v.key || v.key === 'created') && (v.dir === 1 || v.dir === -1)) return v;
  } catch {
    /* ignore */
  }
  return { key: 'created', dir: -1 };
}

function StatusCell({ song }: { song: Song }) {
  const p = songProgress(song);
  switch (song.status) {
    case 'processing':
      return (
        <div className="ot-status-cell is-busy" title={p.label}>
          <ProgressBar value={p.fraction} label="Pipeline progress" />
          <span>{p.current ? `${Math.round(p.fraction * 100)}%` : 'Processing'}</span>
        </div>
      );
    case 'queued':
      return (
        <div className="ot-status-cell is-idle" title="Waiting for the pipeline">
          <Clock size={12} />
          <span>Queued</span>
        </div>
      );
    case 'error':
      return (
        <div className="ot-status-cell is-error" title={p.label}>
          <CircleAlert size={12} />
          <span>{p.label}</span>
        </div>
      );
    default:
      return p.failed.length ? (
        <div className="ot-status-cell is-warn" title={p.label}>
          <TriangleAlert size={12} />
          <span>{p.label}</span>
        </div>
      ) : (
        <div className="ot-status-cell is-ok" title="All analysis finished">
          <CircleCheck size={12} />
          <span>Ready</span>
        </div>
      );
  }
}

export default function FilesPanel() {
  const songsById = useLibrary((s) => s.songs);
  const order = useLibrary((s) => s.order);
  const selectedId = useLibrary((s) => s.selectedId);
  const backend = useLibrary((s) => s.backend);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortState>(loadSort);
  /** Row whose context menu is open (outlined; the open song does not change). */
  const [contextId, setContextId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const rows = useMemo(
    () => sortSongs(filterSongs(order.map((id) => songsById[id]).filter(Boolean), query), sort),
    [order, songsById, query, sort],
  );
  const selected = selectedId ? songsById[selectedId] : undefined;
  const busyCount = useMemo(() => order.filter((id) => isBusy(songsById[id])).length, [order, songsById]);
  const totalBytes = useMemo(() => order.reduce((a, id) => a + (songsById[id]?.size_bytes ?? 0), 0), [order, songsById]);

  useEffect(() => {
    try {
      localStorage.setItem(SORT_STORAGE, JSON.stringify(sort));
    } catch {
      /* ignore */
    }
  }, [sort]);

  // Keep the open song visible when it changes (e.g. after an import).
  useEffect(() => {
    if (!selectedId) return;
    scrollIntoViewWithin(scrollRef.current, scrollRef.current?.querySelector(`[data-song-id="${CSS.escape(selectedId)}"]`));
  }, [selectedId]);

  const select = (id: string) => useLibrary.getState().select(id);
  const openInEditor = (id: string) => {
    select(id);
    useUi.getState().focusPanel('editor');
  };

  const onHeaderClick = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === 'name' ? 1 : -1 }));

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (rows.length === 0) return;
    const index = rows.findIndex((r) => r.id === selectedId);
    let next = -1;
    switch (e.key) {
      case 'ArrowDown':
        next = Math.min(rows.length - 1, index + 1);
        break;
      case 'ArrowUp':
        next = Math.max(0, index < 0 ? 0 : index - 1);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = rows.length - 1;
        break;
      case 'Enter':
        if (selected) openInEditor(selected.id);
        e.preventDefault();
        return;
      case 'Delete':
      case 'Backspace':
        if (selected) void deleteSong(selected);
        e.preventDefault();
        return;
      default:
        return;
    }
    e.preventDefault();
    if (next >= 0 && rows[next]) select(rows[next].id);
  };

  const toolbar = (
    <div className="ot-panel-toolbar">
      <button
        type="button"
        className="ot-icon-btn"
        title={backend === 'offline' ? 'Import needs the backend (offline)' : 'Import audio…'}
        aria-label="Import audio"
        disabled={backend === 'offline'}
        onClick={openImportDialog}
      >
        <FolderOpen size={14} />
      </button>
      <button
        type="button"
        className="ot-icon-btn"
        title="Re-run analysis of the open song"
        aria-label="Re-run analysis"
        disabled={!selected || isBusy(selected)}
        onClick={() => selected && void rerunAll(selected)}
      >
        <RotateCcw size={14} />
      </button>
      <button
        type="button"
        className="ot-icon-btn"
        title="Delete the open song"
        aria-label="Delete song"
        disabled={!selected}
        onClick={() => selected && void deleteSong(selected)}
      >
        <Trash2 size={14} />
      </button>
      <div className="ot-search">
        <Search size={12} aria-hidden />
        <input
          className="ot-input"
          placeholder="Filter"
          value={query}
          aria-label="Filter songs"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQuery('');
          }}
        />
      </div>
    </div>
  );

  let body;
  if (order.length === 0) {
    body =
      backend === 'offline' ? (
        <EmptyState icon={<ServerOff size={22} strokeWidth={1.5} />} title="Backend offline">
          The song library lives in the backend. {engineStartHint()} Overtone reconnects by itself.
        </EmptyState>
      ) : backend === 'connecting' ? (
        <EmptyState icon={<LoaderCircle size={20} className="ot-spin" />} title="Loading library…" />
      ) : (
        <EmptyState
          icon={<FileAudio size={26} strokeWidth={1.3} />}
          title="No songs yet"
          action={
            <button type="button" className="ot-btn is-primary" onClick={openImportDialog} data-testid="files-import">
              <FolderOpen size={13} /> Import…
            </button>
          }
        >
          Import an audio file ({ACCEPTED_LABEL}) or drop it anywhere in the window. Overtone separates the stems and
          writes the lead sheet automatically.
        </EmptyState>
      );
  } else {
    body = (
      <div className="ot-files-scroll" ref={scrollRef} tabIndex={0} onKeyDown={onKeyDown} aria-label="Songs">
        <table className="ot-table ot-files-table" role="grid" style={{ minWidth: TABLE_MIN_WIDTH }}>
          <colgroup>
            {COLUMNS.map((c) => (
              <col key={c.key} style={c.width ? { width: c.width } : undefined} />
            ))}
          </colgroup>
          <thead>
            <tr>
              {COLUMNS.map((c) => (
                <th
                  key={c.key}
                  className={clsx('is-sortable', { 'is-num': c.num })}
                  aria-sort={sort.key === c.key ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}
                  onClick={() => onHeaderClick(c.key)}
                >
                  {c.label}
                  {sort.key === c.key && (
                    <span className="ot-sort">{sort.dir === 1 ? <ArrowUp size={10} /> : <ArrowDown size={10} />}</span>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const open = s.id === selectedId;
              return (
                <tr
                  key={s.id}
                  data-song-id={s.id}
                  aria-selected={open}
                  className={clsx({ 'is-open': open, 'is-selected': open, 'is-context': s.id === contextId })}
                  // Opening a song loads its audio (and stops playback), so only the
                  // primary button opens it; right-click just targets the row's menu.
                  onMouseDown={(e) => {
                    if (e.button === 0) select(s.id);
                  }}
                  onDoubleClick={() => openInEditor(s.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setContextId(s.id);
                    openContextMenu({
                      x: e.clientX,
                      y: e.clientY,
                      label: s.title,
                      items: songMenuEntries(s, { onOpen: () => openInEditor(s.id) }),
                      onClose: () => setContextId((cur) => (cur === s.id ? null : cur)),
                    });
                  }}
                >
                  <td title={`${s.title}${s.artist ? ` — ${s.artist}` : ''}\n${s.filename}`}>
                    <div className="ot-files-name">
                      <FileAudio size={13} aria-hidden />
                      <span>{s.title}</span>
                      {s.artist && <span className="ot-files-artist">{s.artist}</span>}
                    </div>
                  </td>
                  <td>
                    <StatusCell song={s} />
                  </td>
                  <td className="is-num">{s.duration_s > 0 ? formatTime(s.duration_s, 3) : '—'}</td>
                  <td className="is-num">{formatSampleRate(s.sample_rate)}</td>
                  <td>{formatChannels(s.channels)}</td>
                  <td className="is-num">{formatBytes(s.size_bytes)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {rows.length === 0 && <div className="ot-empty" style={{ height: 'auto' }}>No songs match “{query}”.</div>}
      </div>
    );
  }

  return (
    <div className="ot-panel ot-files" data-testid="files-panel">
      {toolbar}
      {body}
      {order.length > 0 && (
        <div className="ot-panel-footer">
          <span>
            {order.length} song{order.length === 1 ? '' : 's'} · {formatBytes(totalBytes)}
          </span>
          {busyCount > 0 && (
            <span className="ot-dim">
              <LoaderCircle size={11} className="ot-spin" style={{ verticalAlign: -1 }} /> {busyCount} processing
            </span>
          )}
        </div>
      )}
    </div>
  );
}
