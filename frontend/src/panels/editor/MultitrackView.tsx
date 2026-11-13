/**
 * Multitrack mode body: one track per separated stem (header with colour bar,
 * name, mute / solo / volume bound to engine.setStem, a level meter, and a
 * coloured clip with the stem's waveform), then the mix / master track.
 *
 * Stem controls act on the engine's stems playback. Touching one while the
 * engine plays the mix switches it to stems playback, so what you change is
 * what you hear; the master header shows and switches the source.
 */
import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { Volume2 } from 'lucide-react';
import { engine } from '../../audio/engine';
import { subscribeFrame, useEngineState } from '../../audio/hooks';
import type { MeterReading, StemMix } from '../../audio/types';
import { CANONICAL_STEMS, type Song } from '../../score/types';
import { useLibrary } from '../../state/library';
import { selectVisibleRange, useView } from '../../state/view';
import { useCanvasLayer } from '../../editor/canvasLayer';
import { stemsVersion, usePeaks, type Resource } from '../../editor/data';
import { isSliderKey } from '../../editor/focus';
import { MeterBallistics } from '../levels/meterDraw';
import { getPalette, stemColor } from '../../editor/palette';
import type { PeakData } from '../../editor/peaks';
import { drawClip } from '../../editor/render/audio';
import type { EditorScoreData } from '../../editor/scoreData';
import { onViewChange } from './Timeline';
import { keepFocus } from './TransportStrip';

export const TRACK_HEADER_W = 200;
const MIN_ROW_H = 58;
const MAX_ROW_H = 136;

const STEM_TITLES: Record<string, string> = {
  vocals: 'Vocals',
  drums: 'Drums',
  bass: 'Bass',
  guitar: 'Guitar',
  piano: 'Piano',
  other: 'Other',
  mix: 'Mix',
};

export function stemTitle(stem: string): string {
  return STEM_TITLES[stem] ?? stem.charAt(0).toUpperCase() + stem.slice(1);
}

/** Stems in canonical order, unknown names after them. */
export function orderStems(stems: string[]): string[] {
  const rank = (s: string) => {
    const i = (CANONICAL_STEMS as readonly string[]).indexOf(s);
    return i < 0 ? CANONICAL_STEMS.length : i;
  };
  return [...new Set(stems)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

// ---- gain <-> slider ------------------------------------------------------ //

const MIN_DB = -48;
const MAX_DB = 6;

/** Slider position 0..1000: 0 is silence, the rest spans -48..+6 dB. */
export function gainToSlider(gain: number): number {
  if (!(gain > 0)) return 0;
  const db = 20 * Math.log10(gain);
  return Math.round(Math.min(1, Math.max(0.001, (db - MIN_DB) / (MAX_DB - MIN_DB))) * 1000);
}

export function sliderToGain(pos: number): number {
  if (pos <= 0) return 0;
  const db = MIN_DB + (Math.min(1000, pos) / 1000) * (MAX_DB - MIN_DB);
  return Math.min(2, 10 ** (db / 20));
}

export function formatDb(gain: number): string {
  if (!(gain > 0)) return '-∞';
  const db = 20 * Math.log10(gain);
  const r = Math.round(db * 10) / 10;
  return `${r > 0 ? '+' : ''}${r.toFixed(1)}`;
}

// ---- meters ---------------------------------------------------------------- //

/** Bottom of the track meters' scale. */
const METER_FLOOR_DB = -60;

/** Height of a level on a track meter, 0..1 (-60 dB .. 0 dBFS). */
export function meterFraction(db: number): number {
  return Number.isFinite(db) ? Math.min(1, Math.max(0, (db - METER_FLOOR_DB) / -METER_FLOOR_DB)) : 0;
}

/**
 * Small stereo peak meter with peak hold, updated every frame without React.
 * Ballistics (instant attack, steady release, a hold line that falls after
 * 1.5 s) are the app's shared ones, so the tracks read like the Levels panel
 * and the Mixer.
 */
function Meter({ read }: { read: () => MeterReading }) {
  const coverRefs = [useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const holdRefs = [useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    const ballistics = new MeterBallistics();
    let last = '';
    return subscribeFrame((_t, now) => {
      let m: MeterReading;
      try {
        m = readRef.current();
      } catch {
        return;
      }
      ballistics.update(m, now);
      const lv = ballistics.ch.map((c) => meterFraction(c.peakDb));
      const hv = ballistics.ch.map((c) => meterFraction(c.holdDb));
      const key = `${lv[0].toFixed(3)}|${lv[1].toFixed(3)}|${hv[0].toFixed(3)}|${hv[1].toFixed(3)}`;
      if (key === last) return;
      last = key;
      for (let c = 0; c < 2; c++) {
        // The cover hides the unlit part of the gradient, from the top down.
        const cover = coverRefs[c].current;
        if (cover) cover.style.height = `${(1 - lv[c]) * 100}%`;
        const hold = holdRefs[c].current;
        if (hold) {
          hold.style.display = hv[c] > 0 ? 'block' : 'none';
          hold.style.bottom = `${hv[c] * 100}%`;
        }
      }
    });
    // The ref objects are stable for the component's lifetime (only the arrays holding them are not).
  }, []);
  return (
    <div className="ot-ed-meter" aria-hidden="true">
      {[0, 1].map((c) => (
        <div key={c} className="ot-ed-meter-bar">
          <div ref={coverRefs[c]} className="ot-ed-meter-cover" />
          <div ref={holdRefs[c]} className="ot-ed-meter-hold" style={{ display: 'none' }} />
        </div>
      ))}
    </div>
  );
}

// ---- headers ----------------------------------------------------------------- //

function VolumeControl({
  gain,
  disabled,
  onChange,
  label,
}: {
  gain: number;
  disabled: boolean;
  onChange: (gain: number) => void;
  label: string;
}) {
  return (
    <div className="ot-ed-thead-row ot-ed-vol" title={`${label}: ${formatDb(gain)} dB (double-click for 0 dB)`}>
      <Volume2 size={12} strokeWidth={1.75} aria-hidden="true" />
      <input
        type="range"
        className="ot-ed-slider"
        min={0}
        max={1000}
        step={1}
        value={gainToSlider(gain)}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onChange(sliderToGain(Number(e.currentTarget.value)))}
        onDoubleClick={() => onChange(1)}
        // A focused slider moves with the arrow keys; keep them from also nudging the playhead.
        onKeyDown={(e) => {
          if (isSliderKey(e)) e.stopPropagation();
        }}
      />
      <span className="ot-ed-db">{formatDb(gain)}</span>
    </div>
  );
}

/** Make sure stem edits are audible: switch the engine to stems playback when possible. */
function ensureStemsSource(stem: string) {
  const st = engine.getState();
  if (st.source !== 'stems' && st.availableStems.includes(stem)) engine.setSource('stems');
}

/** Why a stem's controls are disabled, or null when its audio is playable. */
export function stemAudioNote(
  stem: string,
  st: { sameSong: boolean; available: string[]; pending: string[]; loading: boolean; error: string | null },
): { text: string; title?: string } | null {
  if (st.sameSong && st.available.includes(stem)) return null;
  if (!st.sameSong || st.loading || st.pending.includes(stem)) return { text: 'Loading audio…' };
  // Neither playable nor queued: the engine gave up on it (it reports why in `error`).
  if (st.error) return { text: 'Audio unavailable', title: st.error };
  return { text: 'Loading audio…' }; // about to be queued (stems that just arrived)
}

function StemHeader({
  stem,
  mix,
  available,
  note,
}: {
  stem: string;
  mix: StemMix | undefined;
  available: boolean;
  note: { text: string; title?: string } | null;
}) {
  const state = mix ?? { gain: 1, muted: false, solo: false };
  const set = (patch: Partial<StemMix>) => {
    ensureStemsSource(stem);
    engine.setStem(stem, patch);
  };
  return (
    <div className="ot-ed-thead" data-timeline-ignore>
      <div className="ot-ed-thead-color" style={{ background: `var(--ot-stem-${stem}, var(--ot-stem-other))` }} />
      <div className="ot-ed-thead-body">
        <div className="ot-ed-thead-row">
          <span className="ot-ed-tname" title={stemTitle(stem)}>
            {stemTitle(stem)}
          </span>
          <button
            type="button"
            className="ot-ed-ms is-mute"
            onMouseDown={keepFocus}
            aria-pressed={state.muted}
            disabled={!available}
            aria-label={`Mute ${stemTitle(stem)}`}
            title={`Mute ${stemTitle(stem)}`}
            onClick={() => set({ muted: !state.muted })}
          >
            M
          </button>
          <button
            type="button"
            className="ot-ed-ms is-solo"
            onMouseDown={keepFocus}
            aria-pressed={state.solo}
            disabled={!available}
            aria-label={`Solo ${stemTitle(stem)}`}
            title={`Solo ${stemTitle(stem)}`}
            onClick={() => set({ solo: !state.solo })}
          >
            S
          </button>
        </div>
        <VolumeControl
          gain={state.gain}
          disabled={!available}
          label={`${stemTitle(stem)} volume`}
          onChange={(gain) => set({ gain })}
        />
        {note && (
          <div className="ot-ed-thead-note" title={note.title}>
            {note.text}
          </div>
        )}
      </div>
      <Meter read={() => engine.getStemMeter(stem)} />
    </div>
  );
}

function MasterHeader({ hasStems }: { hasStems: boolean }) {
  const masterGain = useEngineState((s) => s.masterGain);
  const source = useEngineState((s) => s.source);
  const canStems = useEngineState((s) => s.availableStems.length > 0);
  return (
    <div className="ot-ed-thead is-master" data-timeline-ignore>
      <div className="ot-ed-thead-color" style={{ background: 'var(--ot-stem-mix)' }} />
      <div className="ot-ed-thead-body">
        <div className="ot-ed-thead-row">
          <span className="ot-ed-tname">Mix</span>
          <div className="ot-ed-seg" role="group" aria-label="Playback source">
            <button
              type="button"
              aria-pressed={source === 'mix'}
              onMouseDown={keepFocus}
              title="Play the original mix"
              onClick={() => engine.setSource('mix')}
            >
              Mix
            </button>
            <button
              type="button"
              aria-pressed={source === 'stems'}
              onMouseDown={keepFocus}
              disabled={!canStems}
              title={hasStems ? 'Play the sum of the stems (mute/solo/volume apply)' : 'Stems are not separated yet'}
              onClick={() => engine.setSource('stems')}
            >
              Stems
            </button>
          </div>
        </div>
        <VolumeControl gain={masterGain} disabled={false} label="Master volume" onChange={(g) => engine.setMasterGain(g)} />
      </div>
      <Meter read={() => engine.getMasterMeter()} />
    </div>
  );
}

// ---- clips ------------------------------------------------------------------ //

function ClipLane({
  peaks,
  title,
  color,
  silent,
  data,
  duration,
}: {
  peaks: Resource<PeakData>;
  title: string;
  /** Resolved colour (palette value). */
  color: string;
  silent: boolean;
  data: EditorScoreData | null;
  duration: number;
}) {
  const showGrid = useView((s) => s.showLanes.beats);
  const props = useRef({ peaks, title, color, silent, data, duration, showGrid });
  props.current = { peaks, title, color, silent, data, duration, showGrid };
  const layer = useCanvasLayer((ctx, width, height, dpr) => {
    const p = props.current;
    const message =
      p.peaks.status === 'loading' || p.peaks.status === 'idle'
        ? 'Loading waveform…'
        : p.peaks.status === 'missing'
          ? 'Waveform not available'
          : p.peaks.status === 'error'
            ? 'Could not load the waveform'
            : null;
    drawClip(ctx, {
      width,
      height,
      dpr,
      view: selectVisibleRange(useView.getState()),
      duration: p.duration,
      peaks: p.peaks.data,
      message,
      title: p.title,
      color: p.color,
      silent: p.silent,
      grid: p.showGrid && p.data ? p.data.grid : null,
      palette: getPalette(),
    });
  });
  const { invalidate } = layer;
  useEffect(() => onViewChange(invalidate), [invalidate]);
  useEffect(() => invalidate(), [invalidate, peaks.data, peaks.status, title, color, silent, data, duration, showGrid]);
  return (
    <div className="ot-ed-clip ot-ed-canvas-wrap" data-status={peaks.status}>
      <canvas ref={layer.ref} className="ot-ed-canvas" />
    </div>
  );
}

function StemTrack({
  songId,
  stem,
  version,
  height,
  data,
  duration,
  mix,
  available,
  note,
  silent,
}: {
  songId: string;
  stem: string;
  version: string | null;
  height: number;
  data: EditorScoreData | null;
  duration: number;
  mix: StemMix | undefined;
  available: boolean;
  note: { text: string; title?: string } | null;
  silent: boolean;
}) {
  const peaks = usePeaks(songId, stem, version);
  return (
    <div className="ot-ed-track" style={{ height }} data-testid={`editor-track-${stem}`}>
      <StemHeader stem={stem} mix={mix} available={available} note={note} />
      <ClipLane peaks={peaks} title={stemTitle(stem)} color={stemColor(getPalette(), stem)} silent={silent} data={data} duration={duration} />
    </div>
  );
}

/** Explains why there are no stem tracks yet (separation queued, running, failed…). */
function StemsPlaceholder({ song, height }: { song: Song; height: number }) {
  const st = song.stages.separate;
  const pct = Math.round((st?.progress ?? 0) * 100);
  let text: string;
  switch (st?.status) {
    case 'running':
      text = `Separating stems… ${pct}%${st.message ? ` · ${st.message}` : ''}`;
      break;
    case 'error':
      text = `Stem separation failed${st.error ? `: ${st.error}` : ''}`;
      break;
    case 'skipped':
      text = 'Stem separation was skipped for this song';
      break;
    case 'done':
      text = 'Separation finished without stems';
      break;
    default:
      text = 'Stems appear here once separation has run';
  }
  return (
    <div className="ot-ed-track ot-ed-track-placeholder" style={{ height }} data-testid="editor-stems-placeholder">
      <div className="ot-ed-thead" data-timeline-ignore>
        <div className="ot-ed-thead-color" style={{ background: 'var(--ot-border-strong)' }} />
        <div className="ot-ed-thead-body">
          <span className="ot-ed-tname">Stems</span>
        </div>
      </div>
      <div className="ot-ed-placeholder-body">
        <span>{text}</span>
        {st?.status === 'running' && (
          <div className="ot-ed-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
            <div style={{ width: `${pct}%` }} />
          </div>
        )}
        {st?.status === 'error' && (
          <button
            type="button"
            className="ot-ed-textbtn"
            data-timeline-ignore
            onClick={() => void useLibrary.getState().reprocess(song.id, ['separate'], true).catch(() => {})}
          >
            Retry separation
          </button>
        )}
      </div>
    </div>
  );
}

export function MultitrackView({
  song,
  mixPeaks,
  data,
  duration,
  scrollerRef,
  onGutterChange,
}: {
  song: Song;
  mixPeaks: Resource<PeakData>;
  data: EditorScoreData | null;
  duration: number;
  scrollerRef: MutableRefObject<HTMLDivElement | null>;
  /** Reports the width of the vertical scrollbar so the ruler lines up with the clips. */
  onGutterChange: (px: number) => void;
}) {
  const stems = orderStems(song.stems ?? []);
  const version = stemsVersion(song);
  const engineSong = useEngineState((s) => s.songId);
  const engineStems = useEngineState((s) => s.stems);
  const available = useEngineState((s) => s.availableStems);
  const pending = useEngineState((s) => s.pendingStems);
  const engineLoading = useEngineState((s) => s.loading);
  const engineError = useEngineState((s) => s.error);
  const sameSong = engineSong === song.id;
  const anySolo = sameSong && stems.some((s) => engineStems[s]?.solo);
  const [bodyH, setBodyH] = useState(0);
  const rowCount = (stems.length || 1) + 1;
  const rowH = Math.max(MIN_ROW_H, Math.min(MAX_ROW_H, Math.floor(bodyH / rowCount) || MIN_ROW_H));

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const measure = () => {
      setBodyH(el.clientHeight);
      onGutterChange(Math.max(0, el.offsetWidth - el.clientWidth));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [scrollerRef, onGutterChange]);
  // The scrollbar comes and goes with the number of rows.
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (el) onGutterChange(Math.max(0, el.offsetWidth - el.clientWidth));
  });

  const palette = getPalette();
  return (
    <div className="ot-ed-tracks" ref={scrollerRef} data-testid="editor-tracks">
      {stems.length === 0 && <StemsPlaceholder song={song} height={rowH} />}
      {stems.map((stem) => {
        const mix = sameSong ? engineStems[stem] : undefined;
        const silent = !!mix && (mix.muted || (anySolo && !mix.solo));
        return (
          <StemTrack
            key={stem}
            songId={song.id}
            stem={stem}
            version={version}
            height={rowH}
            data={data}
            duration={duration}
            mix={mix}
            available={sameSong && available.includes(stem)}
            note={stemAudioNote(stem, { sameSong, available, pending, loading: engineLoading, error: engineError })}
            silent={silent}
          />
        );
      })}
      <div className="ot-ed-track is-master" style={{ height: rowH }} data-testid="editor-track-mix">
        <MasterHeader hasStems={stems.length > 0} />
        <ClipLane peaks={mixPeaks} title="Mix" color={palette.stems.mix} silent={false} data={data} duration={duration} />
      </div>
    </div>
  );
}
