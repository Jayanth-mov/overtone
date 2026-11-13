/**
 * History: the analysis pipeline of the open song, stage by stage, with status,
 * progress, message, model, elapsed time and errors. Re-run one stage (hover a
 * row), re-run everything, or cancel while it is processing.
 */
import clsx from 'clsx';
import { Circle, CircleCheck, CircleMinus, CircleX, History, LoaderCircle, RotateCcw, Square } from 'lucide-react';
import '../../shell/panels.css';
import { STAGE_ORDER, type Song, type StageName, type StageState } from '../../score/types';
import { selectSelectedSong, useLibrary } from '../../state/library';
import { formatElapsed, secondsBetween } from '../../shell/format';
import { cancelProcessing, rerunAll, rerunStage } from '../../shell/songActions';
import { STAGE_INFO, isBusy, songProgress } from '../../shell/songStatus';
import { EmptyState, ProgressBar, useNow } from '../../shell/ui';

function StageIcon({ status }: { status: StageState['status'] }) {
  switch (status) {
    case 'done':
      return <CircleCheck size={13} />;
    case 'running':
      return <LoaderCircle size={13} className="ot-spin" />;
    case 'error':
      return <CircleX size={13} />;
    case 'skipped':
      return <CircleMinus size={13} />;
    default:
      return <Circle size={13} />;
  }
}

function StageRow({ song, stage, now, busy }: { song: Song; stage: StageName; now: number; busy: boolean }) {
  const st = song.stages[stage];
  const info = STAGE_INFO[stage];
  const elapsed =
    st.status === 'running'
      ? secondsBetween(st.started_at, null, now)
      : st.started_at && st.finished_at
        ? secondsBetween(st.started_at, st.finished_at)
        : null;
  const pct = Math.round((st.progress || 0) * 100);
  return (
    <li className={clsx('ot-stage', `is-${st.status}`)} data-stage={stage} title={info.description}>
      <span className="ot-stage-icon" aria-label={st.status}>
        <StageIcon status={st.status} />
      </span>
      <div>
        <div className="ot-stage-line">
          <span className="ot-stage-name">{info.label}</span>
          <span className="ot-stage-model">{st.model ?? ''}</span>
          <span className="ot-stage-time">
            {elapsed !== null ? formatElapsed(elapsed) : st.status === 'skipped' ? 'skipped' : ''}
          </span>
          <button
            type="button"
            className="ot-icon-btn ot-stage-rerun"
            title={`Re-run ${info.label}`}
            aria-label={`Re-run ${info.label}`}
            disabled={busy}
            onClick={() => void rerunStage(song, stage)}
          >
            <RotateCcw size={11} />
          </button>
        </div>
        {st.status === 'running' && (
          <div className="ot-stage-progress">
            <ProgressBar value={st.progress || 0} indeterminate={!st.progress} label={`${info.label} progress`} />
            <span>{st.progress ? `${pct}%` : ''}</span>
          </div>
        )}
        {st.message && st.status !== 'done' && <div className="ot-stage-msg">{st.message}</div>}
        {st.error && <div className="ot-stage-error">{st.error}</div>}
      </div>
    </li>
  );
}

export default function HistoryPanel() {
  const song = useLibrary(selectSelectedSong);
  const busy = isBusy(song);
  const now = useNow(1000, busy);

  if (!song) {
    return (
      <div className="ot-panel" data-testid="history-panel">
        <EmptyState icon={<History size={22} strokeWidth={1.4} />} title="No song open">
          Select a song in Files to see its analysis steps.
        </EmptyState>
      </div>
    );
  }

  const progress = songProgress(song);
  const done = STAGE_ORDER.filter((s) => ['done', 'skipped'].includes(song.stages[s].status)).length;
  const total = STAGE_ORDER.reduce((a, s) => {
    const st = song.stages[s];
    const sec = st.started_at && st.finished_at ? secondsBetween(st.started_at, st.finished_at) : null;
    return a + (sec ?? 0);
  }, 0);

  return (
    <div className="ot-panel" data-testid="history-panel">
      <div className="ot-panel-toolbar">
        <span className="ot-history-song" title={song.title}>
          {song.title}
        </span>
        <span className="ot-spacer" />
        <button type="button" className="ot-btn is-small" disabled={busy} onClick={() => void rerunAll(song)}>
          <RotateCcw size={11} /> Re-run All
        </button>
        <button type="button" className="ot-btn is-small" disabled={!busy} onClick={() => void cancelProcessing(song)}>
          <Square size={10} /> Cancel
        </button>
      </div>
      <div className="ot-panel-body">
        <ol className="ot-stages" aria-label="Pipeline stages">
          {STAGE_ORDER.map((stage) => (
            <StageRow key={stage} song={song} stage={stage} now={now} busy={busy} />
          ))}
        </ol>
      </div>
      <div className="ot-panel-footer">
        <span>{busy ? progress.label : `${done} of ${STAGE_ORDER.length} steps done`}</span>
        <span className="ot-spacer" />
        <span>
          {song.options.quality === 'best' ? 'Best quality' : 'Fast'}
          {total > 0 && !busy ? ` · ${formatElapsed(total)}` : ''}
        </span>
      </div>
    </div>
  );
}
