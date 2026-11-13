import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCommand, getCommands } from '../../shell/commands';
import { useLibrary } from '../../state/library';
import { useView } from '../../state/view';
import { allStages, buildDemoSong, peaksFor, stageState } from '../../editor/testing/demoSong';
import EditorPanel from './EditorPanel';
import { formatDb, gainToSlider, meterFraction, orderStems, sliderToGain, stemAudioNote } from './MultitrackView';
import { processingStatus } from './TransportStrip';

// A short song keeps the synthesis cheap; canvases are inert in happy-dom.
const demo = buildDemoSong({ rate: 4000 });
const mixPeaks = peaksFor(demo.mix, demo.rate, 1024);

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/peaks/mix')) return respond(mixPeaks);
      if (url.includes('/spectrogram/mix')) return respond({ detail: 'not found' }, 404);
      return respond({ detail: 'not found' }, 404);
    }),
  );
  useView.setState({ viewStart: 0, viewEnd: 0, selection: null, duration: 0, mode: 'waveform', spectral: 'split' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  useLibrary.setState({ songs: {}, order: [], selectedId: null, scores: {} });
});

function selectSong(song = demo.song, score = demo.score) {
  act(() => {
    useLibrary.setState({ songs: { [song.id]: song }, order: [song.id], selectedId: song.id, scores: { [song.id]: score } });
  });
}

describe('EditorPanel', () => {
  it('shows the empty state with a disabled transport when no song is selected', () => {
    render(<EditorPanel />);
    expect(screen.getByText('No song open')).toBeTruthy();
    expect(screen.getByTestId('editor').getAttribute('data-state')).toBe('empty');
    expect((screen.getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows ingest progress while the song is being prepared', () => {
    const song = {
      ...demo.song,
      status: 'processing' as const,
      stages: { ...allStages('pending', demo.song.created_at), ingest: stageState('running', demo.song.created_at, 0.5) },
    };
    selectSong(song, null as never);
    render(<EditorPanel />);
    expect(screen.getByText(`Preparing “${song.title}”`)).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
  });

  it('renders the workspace, sets the view to the whole song and loads the peaks', async () => {
    selectSong();
    render(<EditorPanel />);
    expect(screen.getByTestId('editor').getAttribute('data-state')).toBe('ready');
    await waitFor(() => expect(screen.getByTestId('editor-waveform').getAttribute('data-status')).toBe('ready'));
    const v = useView.getState();
    expect(v.duration).toBe(demo.song.duration_s);
    expect([v.viewStart, v.viewEnd]).toEqual([0, demo.song.duration_s]);
    // Missing spectrogram is a state, not an error.
    await waitFor(() => expect(screen.getByTestId('editor-spectral').getAttribute('data-status')).toBe('missing'));
    // Lane labels for the score's lanes.
    expect(screen.getAllByText('Chords').length).toBeGreaterThan(0);
  });

  it('switches to multitrack with one track per stem plus the mix', () => {
    selectSong();
    useView.setState({ mode: 'multitrack' });
    render(<EditorPanel />);
    for (const stem of ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other', 'mix']) {
      expect(screen.getByTestId(`editor-track-${stem}`)).toBeTruthy();
    }
  });

  it('registers the View commands', async () => {
    render(<EditorPanel />);
    await Promise.resolve();
    for (const id of ['view.zoomIn', 'view.zoomOut', 'view.zoomFull', 'view.zoomSelection', 'view.spectral.toggle', 'view.mode.toggle', 'view.timeFormat.toggle', 'view.loopSelection', 'view.followPlayhead']) {
      expect(getCommand(id), id).toBeDefined();
    }
    expect(getCommand('view.zoomIn')!.shortcut).toBe('=');
    expect(getCommand('view.spectral.toggle')!.shortcut).toBe('Shift+D');
    // One key, one command: L is not bound twice.
    expect(getCommands().filter((c) => c.shortcut === 'L').length).toBeLessThanOrEqual(1);
  });
});

describe('multitrack helpers', () => {
  it('maps gain to the slider and back', () => {
    expect(gainToSlider(0)).toBe(0);
    expect(sliderToGain(0)).toBe(0);
    expect(sliderToGain(gainToSlider(1))).toBeCloseTo(1, 2);
    expect(sliderToGain(1000)).toBeCloseTo(10 ** (6 / 20), 6);
    expect(gainToSlider(2)).toBe(1000);
    expect(formatDb(1)).toBe('0.0');
    expect(formatDb(2)).toBe('+6.0');
    expect(formatDb(0.5)).toBe('-6.0');
    expect(formatDb(0)).toBe('-∞');
  });

  it('scales track meters from -60 dB to 0 dBFS', () => {
    expect(meterFraction(0)).toBe(1);
    expect(meterFraction(-30)).toBeCloseTo(0.5, 9);
    expect(meterFraction(-120)).toBe(0);
    expect(meterFraction(6)).toBe(1);
    expect(meterFraction(Number.NaN)).toBe(0);
  });

  it('says why a stem cannot be played yet, and when it never will', () => {
    const base = { sameSong: true, available: ['vocals'], pending: ['bass'], loading: false, error: null };
    expect(stemAudioNote('vocals', base)).toBeNull();
    expect(stemAudioNote('bass', base)!.text).toBe('Loading audio…');
    expect(stemAudioNote('vocals', { ...base, sameSong: false })!.text).toBe('Loading audio…'); // another song loaded
    // The engine dropped it with an error: not "loading" forever.
    const failed = stemAudioNote('drums', { ...base, error: 'Could not load the drums stem: HTTP 500' })!;
    expect(failed.text).toBe('Audio unavailable');
    expect(failed.title).toContain('HTTP 500');
  });

  it('orders stems canonically', () => {
    expect(orderStems(['other', 'bass', 'vocals', 'synth', 'drums'])).toEqual(['vocals', 'drums', 'bass', 'other', 'synth']);
  });

  it('describes the running pipeline stage', () => {
    expect(processingStatus(demo.song)).toBeNull();
    const running = {
      ...demo.song,
      status: 'processing' as const,
      stages: { ...demo.song.stages, harmony: { ...stageState('running', null, 0.25) } },
    };
    expect(processingStatus(running)).toBe('Detecting chords 25%');
  });
});
