import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeEngine } from '../../audio/testing/fakeEngine';
import type { Score } from '../../score/types';

const { fake } = vi.hoisted(() => ({ fake: { engine: null as FakeEngine | null } }));
vi.mock('../../audio/engine', async () => {
  const m = await import('../../audio/testing/fakeEngine');
  fake.engine = m.createFakeEngine();
  return { engine: fake.engine, createEngine: m.createFakeEngine };
});

import PlaybackFxPanel from './PlaybackFxPanel';
import { useLibrary } from '../../state/library';
import { useView } from '../../state/view';

const engine = () => fake.engine!;

function scoreWithKey(tonic: string, mode: 'major' | 'minor', melody = true): Score {
  return {
    key: { tonic, mode, fifths: 0, confidence: 0.9 },
    melody: melody ? [{ tick: 0, dur: 480, midi: 60, start_s: 0, end_s: 0.5, cents: 0, lyric: null, confidence: 1 }] : [],
  } as unknown as Score;
}

beforeEach(async () => {
  await import('../../audio/engine');
  const e = engine();
  e.calls.length = 0;
  e.setState({
    songId: 'song',
    loaded: true,
    duration: 180,
    speed: 1,
    transpose: 0,
    source: 'mix',
    availableStems: ['vocals', 'drums'],
    loop: null,
    loopEnabled: false,
    metronome: { enabled: false, volume: 0.6, countInBars: 0 },
    guide: { enabled: false, volume: 0.35 },
    error: null,
  });
  useLibrary.setState({ selectedId: null, scores: {} });
  useView.getState().setSelection(null);
});

describe('PlaybackFxPanel', () => {
  it('sets the speed from presets and shows it', () => {
    render(<PlaybackFxPanel />);
    fireEvent.click(screen.getByTestId('speed-75'));
    expect(engine().callsTo('setSpeed')).toEqual([[0.75]]);
    expect(screen.getByText('75 %')).toBeTruthy();
    expect(screen.getByTestId('speed-75').className).toMatch(/smallActive/);
    expect(screen.getByTestId('stretch-status').textContent).toBe('Time-stretch on');
  });

  it('sets the speed from the slider', () => {
    render(<PlaybackFxPanel />);
    fireEvent.change(screen.getByTestId('speed-slider'), { target: { value: '120' } });
    expect(engine().getState().speed).toBe(1.2);
    expect(screen.getByTestId('stretch-status').textContent).toBe('Time-stretch on');
  });

  it('transposes in semitones and resets', () => {
    render(<PlaybackFxPanel />);
    fireEvent.click(screen.getByLabelText('Transpose up a semitone'));
    fireEvent.click(screen.getByLabelText('Transpose up a semitone'));
    expect(engine().getState().transpose).toBe(2);
    expect(screen.getByTestId('transpose').textContent).toContain('+2 st');
    fireEvent.click(screen.getByTestId('transpose-reset'));
    expect(engine().getState().transpose).toBe(0);
  });

  it('shows the resulting key when a score exists', () => {
    useLibrary.setState({ selectedId: 'song', scores: { song: scoreWithKey('C', 'major') } });
    render(<PlaybackFxPanel />);
    expect(screen.getByTestId('key-readout').textContent).toBe('C major');
    act(() => engine().setTranspose(1));
    expect(screen.getByTestId('key-readout').textContent).toBe('C major→D♭ major');
  });

  it('hides the key without a score', () => {
    render(<PlaybackFxPanel />);
    expect(screen.queryByTestId('key-readout')).toBeNull();
  });

  it('controls the metronome, count-in and guide tone', () => {
    useLibrary.setState({ selectedId: 'song', scores: { song: scoreWithKey('A', 'minor', false) } });
    render(<PlaybackFxPanel />);
    fireEvent.click(screen.getByTestId('metronome-toggle'));
    fireEvent.click(screen.getByRole('radio', { name: '2 bars' }));
    fireEvent.click(screen.getByTestId('guide-toggle'));
    expect(engine().getState().metronome).toMatchObject({ enabled: true, countInBars: 2 });
    expect(engine().getState().guide.enabled).toBe(true);
    expect(screen.getByText('No melody yet')).toBeTruthy();
    fireEvent.change(screen.getByTestId('metronome-volume'), { target: { value: '0.25' } });
    expect(engine().getState().metronome.volume).toBe(0.25);
  });

  it('says when there is no beat grid or melody yet (instead of a silent toggle)', () => {
    render(<PlaybackFxPanel />);
    // A song is loaded but its analysis has not produced a score yet.
    expect(screen.getByTestId('metronome-hint').textContent).toBe('No beat grid yet');
    expect(screen.getByTestId('guide-hint').textContent).toBe('No melody yet');
  });

  it('drops the hints once the score has beats and a melody', () => {
    const score = { ...scoreWithKey('C', 'major'), bars: [{ index: 0, tick: 0, ticks: 1920, start_s: 0, end_s: 2, beats_s: [0, 0.5, 1, 1.5], pickup: false }] };
    useLibrary.setState({ selectedId: 'song', scores: { song: score as unknown as Score } });
    render(<PlaybackFxPanel />);
    expect(screen.queryByTestId('metronome-hint')).toBeNull();
    expect(screen.queryByTestId('guide-hint')).toBeNull();
  });

  it('shows no hints without a song', () => {
    act(() => engine().setState({ loaded: false, songId: null }));
    render(<PlaybackFxPanel />);
    expect(screen.queryByTestId('metronome-hint')).toBeNull();
    expect(screen.queryByTestId('guide-hint')).toBeNull();
  });

  it('loops the editor selection', () => {
    useView.getState().setSelection({ start: 30, end: 42.5 });
    render(<PlaybackFxPanel />);
    fireEvent.click(screen.getByTestId('loop-toggle'));
    expect(engine().callsTo('setLoop')).toEqual([[{ start: 30, end: 42.5 }]]);
    expect(engine().callsTo('setLoopEnabled')).toEqual([[true]]);
    expect(screen.getByTestId('loop-toggle').textContent).toContain('0:30.000 – 0:42.500');
    fireEvent.click(screen.getByTestId('loop-clear'));
    expect(engine().getState().loop).toBeNull();
  });

  it('switches the source and changes master volume', () => {
    render(<PlaybackFxPanel />);
    fireEvent.click(screen.getByRole('radio', { name: 'Stems' }));
    expect(engine().getState().source).toBe('stems');
    fireEvent.change(screen.getByTestId('master-volume'), { target: { value: '0.6' } });
    expect(20 * Math.log10(engine().getState().masterGain)).toBeCloseTo(-8, 6);
  });

  it('shows engine errors', () => {
    act(() => engine().setState({ error: 'Could not load the song audio: HTTP 404' }));
    render(<PlaybackFxPanel />);
    expect(screen.getByTestId('playback-error').textContent).toContain('HTTP 404');
  });
});
