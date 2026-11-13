/**
 * Derived pipeline status for a song: overall progress, the stage that is
 * running, and human labels. Used by the Files and History panels and the
 * status bar.
 */
import { STAGE_ORDER, type Song, type StageName, type StageState } from '../score/types';

export const STAGE_INFO: Record<StageName, { label: string; verb: string; description: string }> = {
  ingest: { label: 'Import', verb: 'Importing', description: 'Decode to 44.1 kHz WAV, waveform peaks and spectrogram' },
  rhythm: { label: 'Beats & sections', verb: 'Finding beats', description: 'Beat grid, downbeats, tempo and song sections' },
  separate: {
    label: 'Stem separation',
    verb: 'Separating stems',
    description: 'Split the mix into vocals, drums, bass, guitar, piano and other',
  },
  harmony: { label: 'Chords & key', verb: 'Detecting chords', description: 'Chord sequence and key' },
  melody: { label: 'Vocal melody', verb: 'Tracking melody', description: 'Sung pitch and melody notes' },
  lyrics: { label: 'Lyrics', verb: 'Transcribing lyrics', description: 'Words with timestamps' },
  notes: { label: 'Instrument notes', verb: 'Transcribing notes', description: 'Piano, guitar and bass notes' },
  score: { label: 'Lead sheet', verb: 'Building lead sheet', description: 'Quantize everything into the smart lead sheet' },
};

/** Rough relative cost of each stage, so the overall bar moves at an even pace. */
const STAGE_WEIGHT: Record<StageName, number> = {
  ingest: 1,
  rhythm: 1,
  separate: 6,
  harmony: 1.5,
  melody: 1,
  lyrics: 2.5,
  notes: 2.5,
  score: 0.5,
};

export interface SongProgress {
  /** 0..1 over the whole pipeline. */
  fraction: number;
  /** The running stage (or the next pending one while queued). */
  current: StageName | null;
  /** Progress of the current stage, 0..1. */
  currentProgress: number;
  /** Stages that ended in error. */
  failed: StageName[];
  /** Short status text, e.g. "Separating stems 42%", "Queued", "Ready". */
  label: string;
  tone: 'ok' | 'busy' | 'warn' | 'error' | 'idle';
}

function stageFraction(st: StageState | undefined): number {
  if (!st) return 0;
  switch (st.status) {
    case 'done':
    case 'skipped':
    case 'error':
      return 1;
    case 'running':
      return Math.min(1, Math.max(0, st.progress || 0));
    default:
      return 0;
  }
}

export function songProgress(song: Song): SongProgress {
  let total = 0;
  let done = 0;
  let current: StageName | null = null;
  const failed: StageName[] = [];
  for (const stage of STAGE_ORDER) {
    const st = song.stages?.[stage];
    const w = STAGE_WEIGHT[stage];
    total += w;
    done += w * stageFraction(st);
    if (st?.status === 'running' && current === null) current = stage;
    if (st?.status === 'error') failed.push(stage);
  }
  if (current === null && (song.status === 'queued' || song.status === 'processing')) {
    current = STAGE_ORDER.find((s) => song.stages?.[s]?.status === 'pending') ?? null;
  }
  const fraction = total > 0 ? done / total : 0;
  const currentProgress = current ? stageFraction(song.stages?.[current]) : 0;

  let label: string;
  let tone: SongProgress['tone'];
  switch (song.status) {
    case 'queued':
      label = 'Queued';
      tone = 'idle';
      break;
    case 'processing': {
      const running = current && song.stages?.[current]?.status === 'running';
      label = running ? `${STAGE_INFO[current!].verb} ${Math.round(currentProgress * 100)}%` : 'Processing';
      tone = 'busy';
      break;
    }
    case 'error':
      label = failed.length ? `Failed: ${STAGE_INFO[failed[0]].label}` : 'Error';
      tone = 'error';
      break;
    default:
      label = failed.length ? `Ready · ${failed.length} failed` : 'Ready';
      tone = failed.length ? 'warn' : 'ok';
  }
  return { fraction, current, currentProgress, failed, label, tone };
}

export function isBusy(song: Song | null | undefined): boolean {
  return !!song && (song.status === 'processing' || song.status === 'queued');
}
