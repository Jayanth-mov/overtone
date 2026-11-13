/**
 * Status bar (Audition style): state on the left; on the right the open song's
 * sample rate • bit depth • channels, file size, duration, free disk space and
 * the backend connection.
 */
import clsx from 'clsx';
import { LoaderCircle } from 'lucide-react';
import { useEngineState } from '../audio/hooks';
import { formatTime } from '../score/timemap';
import type { Song } from '../score/types';
import { selectSelectedSong, useLibrary, type BackendStatus } from '../state/library';
import { formatBytes, formatChannels, formatSampleRate } from './format';
import { isBusy, songProgress } from './songStatus';
import { useSystem } from './system';

/** The canonical audio.wav is 16-bit PCM (spec §3.1). */
const BIT_DEPTH = '16-bit';

interface StateLine {
  text: string;
  tone: 'ok' | 'busy' | 'warn' | 'error' | 'idle';
  progress?: number;
}

function useStateLine(song: Song | null, backend: BackendStatus): StateLine {
  const playing = useEngineState((s) => s.playing);
  const loading = useEngineState((s) => s.loading);
  const loaded = useEngineState((s) => s.loaded);
  const countingIn = useEngineState((s) => s.countingIn);
  const engineError = useEngineState((s) => s.error);
  const busySong = useLibrary((s) => {
    for (const id of s.order) if (isBusy(s.songs[id])) return s.songs[id];
    return null;
  });
  const songCount = useLibrary((s) => s.order.length);

  if (backend === 'offline') return { text: 'Backend offline', tone: 'error' };
  if (backend === 'connecting') return { text: 'Connecting to the backend…', tone: 'busy' };
  if (engineError) return { text: `Audio error: ${engineError}`, tone: 'error' };
  if (loading && song) return { text: `Loading “${song.title}”…`, tone: 'busy' };
  if (countingIn) return { text: 'Count-in…', tone: 'busy' };
  if (playing) return { text: 'Playing', tone: 'ok' };
  // The open song's own state comes first; then any song processing in the background.
  const processing = song && isBusy(song) ? song : song?.status === 'error' ? null : busySong;
  if (song?.status === 'error') return { text: `${song.title}: ${songProgress(song).label}`, tone: 'error' };
  if (processing) {
    const p = songProgress(processing);
    return { text: `${processing.title}: ${p.label}`, tone: 'busy', progress: p.fraction };
  }
  if (loaded) return { text: 'Stopped', tone: 'idle' };
  if (song) return { text: song.stages.ingest.status === 'done' ? 'Ready' : 'Waiting for import…', tone: 'idle' };
  return { text: songCount ? 'No song open' : 'Library is empty: import a song to begin', tone: 'idle' };
}

export function StatusBar() {
  const song = useLibrary(selectSelectedSong);
  const backend = useLibrary((s) => s.backend);
  const connected = useLibrary((s) => s.connected);
  const streamOpened = useLibrary((s) => s.streamOpened);
  const info = useSystem((s) => s.info);
  const line = useStateLine(song, backend);

  const conn =
    backend === 'offline'
      ? { label: 'Offline', dot: 'is-error', title: 'The backend is not reachable. Click to retry.' }
      : backend === 'connecting' || (!connected && !streamOpened)
        ? { label: 'Connecting…', dot: 'is-warn', title: 'Connecting to the backend' }
        : connected
          ? { label: 'Connected', dot: '', title: 'Connected to the backend with live updates' }
          : { label: 'Reconnecting…', dot: 'is-warn', title: 'Connected, waiting for live updates to resume' };

  return (
    <footer className="ot-statusbar" role="status" aria-label="Status bar" data-testid="statusbar">
      <div className="ot-status-state" data-testid="status-state">
        {line.tone === 'busy' && <LoaderCircle size={12} className="ot-spin" aria-hidden />}
        <span className={clsx({ 'ot-error-text': line.tone === 'error' })}>{line.text}</span>
        {line.progress !== undefined && (
          <div className="ot-progress" aria-hidden>
            <span style={{ width: `${Math.round(line.progress * 100)}%` }} />
          </div>
        )}
      </div>
      {song && (
        <>
          <div className="ot-status-seg" title="Sample rate • bit depth • channels">
            {formatSampleRate(song.sample_rate)} • {BIT_DEPTH} • {formatChannels(song.channels)}
          </div>
          <div className="ot-status-seg" title="Size of the original file">
            {formatBytes(song.size_bytes)}
          </div>
          <div className="ot-status-seg" title="Duration">
            {formatTime(song.duration_s, 3)}
          </div>
        </>
      )}
      {info && (
        <div className="ot-status-seg" title={`Free space on the data volume (${info.data_dir})`} data-testid="status-free">
          {formatBytes(info.disk_free_bytes)} free
        </div>
      )}
      <button
        type="button"
        className="ot-status-seg is-button"
        title={conn.title}
        data-testid="status-connection"
        onClick={() => {
          if (backend !== 'online' || !connected) void useLibrary.getState().retry();
        }}
      >
        <span className={clsx('ot-status-dot', conn.dot)} aria-hidden />
        {conn.label}
      </button>
    </footer>
  );
}
