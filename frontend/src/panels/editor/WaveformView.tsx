/**
 * Waveform mode body: the stereo mix waveform (with its dB scale) and/or the
 * spectral display (with its Hz scale), split by a draggable divider.
 * Display: useView.spectral = off (waveform only) | split | only (spectral only).
 */
import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import type { SpectrogramMeta } from '../../score/types';
import { selectVisibleRange, useView } from '../../state/view';
import { useCanvasLayer } from '../../editor/canvasLayer';
import { useSpectrogramMeta, type Resource, type ResourceStatus } from '../../editor/data';
import { getPalette } from '../../editor/palette';
import type { PeakData } from '../../editor/peaks';
import { drawDbScale, drawWaveform, waveChannels } from '../../editor/render/audio';
import { drawHzScale, drawSpectral } from '../../editor/render/spectral';
import type { EditorScoreData } from '../../editor/scoreData';
import { onViewChange } from './Timeline';

function statusMessage(status: ResourceStatus, what: string, error: string | null): string | null {
  switch (status) {
    case 'loading':
    case 'idle':
      return `Loading ${what}…`;
    case 'missing':
      return `No ${what} for this song yet`;
    case 'error':
      return `Could not load the ${what}${error ? `: ${error}` : ''}`;
    default:
      return null;
  }
}

function WaveBand({ peaks, data }: { peaks: Resource<PeakData>; data: EditorScoreData | null }) {
  const showGrid = useView((s) => s.showLanes.beats);
  const props = useRef({ peaks, data, showGrid });
  props.current = { peaks, data, showGrid };
  const wave = useCanvasLayer((ctx, width, height, dpr) => {
    const p = props.current;
    drawWaveform(ctx, {
      width,
      height,
      dpr,
      view: selectVisibleRange(useView.getState()),
      peaks: p.peaks.data,
      message: statusMessage(p.peaks.status, 'waveform', p.peaks.error),
      grid: p.showGrid && p.data ? p.data.grid : null,
      palette: getPalette(),
    });
  });
  const channels = waveChannels(peaks.data);
  const scale = useCanvasLayer((ctx, width, height, dpr) => drawDbScale(ctx, width, height, channels, dpr, getPalette()));
  const invalidateWave = wave.invalidate;
  useEffect(() => onViewChange(invalidateWave), [invalidateWave]);
  // Depend on the resource fields, not the handle object (a new one each render).
  useEffect(() => invalidateWave(), [invalidateWave, peaks.data, peaks.status, data, showGrid]);
  const invalidateScale = scale.invalidate;
  useEffect(() => invalidateScale(), [invalidateScale, channels]);
  return (
    <>
      <div className="ot-ed-band-main ot-ed-canvas-wrap" data-testid="editor-waveform" data-status={peaks.status}>
        <canvas ref={wave.ref} className="ot-ed-canvas" />
      </div>
      <div className="ot-ed-band-scale ot-ed-canvas-wrap" data-timeline-ignore>
        <canvas ref={scale.ref} className="ot-ed-canvas" />
      </div>
    </>
  );
}

function SpectralBand({
  songId,
  version,
  meta,
  data,
}: {
  songId: string;
  version: string;
  meta: Resource<SpectrogramMeta>;
  data: EditorScoreData | null;
}) {
  const showGrid = useView((s) => s.showLanes.beats);
  const props = useRef({ songId, version, meta, data, showGrid });
  props.current = { songId, version, meta, data, showGrid };
  // Stable callback so the tile store dedupes redraw requests.
  const invalidateRef = useRef<() => void>(() => {});
  const onTileReady = useCallback(() => invalidateRef.current(), []);
  const band = useCanvasLayer((ctx, width, height, dpr) => {
    const p = props.current;
    drawSpectral(ctx, {
      width,
      height,
      dpr,
      view: selectVisibleRange(useView.getState()),
      meta: p.meta.data,
      message:
        p.meta.status === 'missing'
          ? 'No spectral display for this song'
          : statusMessage(p.meta.status, 'spectral display', p.meta.error),
      songId: p.songId,
      name: 'mix',
      version: p.version,
      grid: p.showGrid && p.data ? p.data.grid : null,
      palette: getPalette(),
      onTileReady,
    });
  });
  invalidateRef.current = band.invalidate;
  const metaData = meta.data;
  const scale = useCanvasLayer((ctx, width, height, dpr) => drawHzScale(ctx, width, height, dpr, metaData, getPalette()));
  const invalidateBand = band.invalidate;
  useEffect(() => onViewChange(invalidateBand), [invalidateBand]);
  useEffect(() => invalidateBand(), [invalidateBand, meta.data, meta.status, data, showGrid, songId, version]);
  const invalidateScale = scale.invalidate;
  useEffect(() => invalidateScale(), [invalidateScale, metaData]);
  return (
    <>
      <div className="ot-ed-band-main ot-ed-canvas-wrap" data-testid="editor-spectral" data-status={meta.status}>
        <canvas ref={band.ref} className="ot-ed-canvas" />
      </div>
      <div className="ot-ed-band-scale ot-ed-canvas-wrap" data-timeline-ignore>
        <canvas ref={scale.ref} className="ot-ed-canvas" />
      </div>
    </>
  );
}

/** Horizontal divider between the waveform and the spectral display. */
function Splitter({ container }: { container: RefObject<HTMLDivElement | null> }) {
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const el = container.current;
    if (!el) return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const rect = el.getBoundingClientRect();
    const move = (ev: PointerEvent) => useView.getState().setSplitRatio((ev.clientY - rect.top) / rect.height);
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };
  return (
    <div
      className="ot-ed-splitter"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize waveform and spectral display"
      title="Drag to resize; double-click to reset"
      data-timeline-ignore
      onPointerDown={onPointerDown}
      onDoubleClick={() => useView.getState().setSplitRatio(0.5)}
    >
      <span className="ot-ed-splitter-grip" />
    </div>
  );
}

export function WaveformView({
  songId,
  mixVersion,
  peaks,
  data,
}: {
  songId: string;
  mixVersion: string;
  peaks: Resource<PeakData>;
  data: EditorScoreData | null;
}) {
  const spectral = useView((s) => s.spectral);
  const ratio = useView((s) => s.splitRatio);
  const meta = useSpectrogramMeta(spectral === 'off' ? null : songId, 'mix', mixVersion);
  const bandsRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={bandsRef} className="ot-ed-bands">
      {spectral !== 'only' && (
        <div className="ot-ed-band" style={{ flexGrow: spectral === 'split' ? ratio : 1 }}>
          <WaveBand peaks={peaks} data={data} />
        </div>
      )}
      {spectral === 'split' && <Splitter container={bandsRef} />}
      {spectral !== 'off' && (
        <div className="ot-ed-band" style={{ flexGrow: spectral === 'split' ? 1 - ratio : 1 }}>
          <SpectralBand songId={songId} version={mixVersion} meta={meta} data={data} />
        </div>
      )}
    </div>
  );
}
