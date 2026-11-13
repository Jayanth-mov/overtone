/** Small shell helpers: formatting, pipeline status, import filtering, export names, toasts. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { filenameFromDisposition } from './exporter';
import { formatBytes, formatChannels, formatElapsed, formatSampleRate, secondsBetween, slugForFile } from './format';
import { fileExtension, isAcceptedFile, partitionFiles } from './importer';
import { MAX_TOASTS, errorMessage, notify, useToasts } from './notify';
import { isBusy, songProgress } from './songStatus';
import { doneStages, makeSong, processingStages, stage } from './testing/fixtures';

afterEach(() => {
  useToasts.getState().dismissAll();
  vi.useRealTimers();
});

describe('format', () => {
  it('formats sizes in decimal units like Finder', () => {
    expect(formatBytes(999)).toBe('999 B');
    expect(formatBytes(22_715_904)).toBe('22.72 MB');
    expect(formatBytes(412_380_000_000)).toBe('412.4 GB');
    expect(formatBytes(-1)).toBe('—');
    expect(formatBytes(null)).toBe('—');
  });

  it('formats audio facts and elapsed time', () => {
    expect(formatSampleRate(44100)).toBe('44100 Hz');
    expect(formatChannels(1)).toBe('Mono');
    expect(formatChannels(2)).toBe('Stereo');
    expect(formatChannels(6)).toBe('6 ch');
    expect(formatElapsed(0.84)).toBe('0.8 s');
    expect(formatElapsed(187.3)).toBe('3 m 07 s');
    expect(formatElapsed(3720)).toBe('1 h 02 m');
    expect(secondsBetween('2026-11-12T10:00:00Z', '2026-11-12T10:01:30Z')).toBe(90);
    expect(secondsBetween(null)).toBeNull();
  });

  it('makes safe file names', () => {
    expect(slugForFile('Café: "Live" / Take 2')).toBe('Cafe Live Take 2');
    expect(slugForFile('***')).toBe('song');
  });
});

describe('songProgress', () => {
  it('reports ready songs', () => {
    const p = songProgress(makeSong({ id: 'r' }));
    expect(p).toMatchObject({ fraction: 1, current: null, label: 'Ready', tone: 'ok', failed: [] });
  });

  it('weights stages and names the running one', () => {
    const song = makeSong({ id: 'p', status: 'processing', stages: processingStages('separate', 0.5) });
    const p = songProgress(song);
    expect(p.current).toBe('separate');
    expect(p.label).toBe('Separating stems 50%');
    expect(p.fraction).toBeGreaterThan(0.1);
    expect(p.fraction).toBeLessThan(0.5);
    expect(isBusy(song)).toBe(true);
  });

  it('labels queued, failed and partly failed songs', () => {
    const queued = makeSong({ id: 'q', status: 'queued', stages: processingStages('ingest', 0) });
    expect(songProgress(queued).label).toBe('Queued');
    const errored = makeSong({
      id: 'e',
      status: 'error',
      stages: { ...doneStages(), lyrics: stage({ status: 'error', error: 'no words' }) },
    });
    expect(songProgress(errored)).toMatchObject({ label: 'Failed: Lyrics', tone: 'error', failed: ['lyrics'] });
    const partly = makeSong({ id: 'w', status: 'ready', stages: { ...doneStages(), notes: stage({ status: 'error' }) } });
    expect(songProgress(partly)).toMatchObject({ label: 'Ready · 1 failed', tone: 'warn' });
  });
});

describe('importer', () => {
  it('accepts the supported audio formats only', () => {
    expect(fileExtension('Song.Name.FLAC')).toBe('flac');
    expect(isAcceptedFile({ name: 'a.mp3' })).toBe(true);
    expect(isAcceptedFile({ name: 'b.aif' })).toBe(true);
    expect(isAcceptedFile({ name: 'c.txt' })).toBe(false);
    expect(isAcceptedFile({ name: 'noext' })).toBe(false);
    const { accepted, rejected } = partitionFiles([{ name: 'x.wav' }, { name: 'y.pdf' }, { name: 'z.ogg' }]);
    expect(accepted.map((f) => f.name)).toEqual(['x.wav', 'z.ogg']);
    expect(rejected.map((f) => f.name)).toEqual(['y.pdf']);
  });
});

describe('export file names', () => {
  it('reads Content-Disposition', () => {
    expect(filenameFromDisposition('attachment; filename="golden.mid"')).toBe('golden.mid');
    expect(filenameFromDisposition("attachment; filename*=UTF-8''Caf%C3%A9.musicxml")).toBe('Café.musicxml');
    expect(filenameFromDisposition('attachment; filename=plain.cho')).toBe('plain.cho');
    expect(filenameFromDisposition(null)).toBeNull();
  });
});

describe('notify', () => {
  it('auto-dismisses non-errors, keeps errors and caps the stack', () => {
    vi.useFakeTimers();
    notify({ title: 'saved', kind: 'success' });
    notify({ title: 'broken', kind: 'error' });
    expect(useToasts.getState().toasts).toHaveLength(2);
    vi.advanceTimersByTime(5000);
    expect(useToasts.getState().toasts.map((t) => t.title)).toEqual(['broken']);
    for (let i = 0; i < 10; i++) notify({ title: `e${i}`, kind: 'error' });
    expect(useToasts.getState().toasts).toHaveLength(MAX_TOASTS);
  });

  it('replaces an identical toast instead of stacking it', () => {
    notify({ title: 'Offline', kind: 'error' });
    notify({ title: 'Offline', kind: 'error' });
    expect(useToasts.getState().toasts).toHaveLength(1);
  });

  it('describes thrown values', () => {
    expect(errorMessage(new Error('x'))).toBe('x');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage({ a: 1 })).toBe('{"a":1}');
  });
});
