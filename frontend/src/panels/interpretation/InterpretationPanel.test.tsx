import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_OVERRIDES, type Song } from '../../score/types';
import { makeScore } from '../../score/interpret/fixtures';
import { useInterpretation } from '../../state/interpretation';
import { useLibrary } from '../../state/library';
import InterpretationPanel from './InterpretationPanel';

const score = makeScore({ title: 'Panel Song', tonic: 'Bb', progression: ['Bb', 'Gm', 'Eb', 'F'], seed: 2, centre: 70 });
const song = {
  id: 'panel-song',
  title: 'Panel Song',
  artist: null,
  filename: 'x.wav',
  created_at: '2026-11-12T00:00:00Z',
  duration_s: score.duration_s,
  sample_rate: 44100,
  channels: 2,
  size_bytes: 1,
  status: 'ready',
  stages: {},
  stems: [],
  has_score: true,
  options: { quality: 'fast', language: null },
  overrides: DEFAULT_OVERRIDES,
} as unknown as Song;

describe('InterpretationPanel', () => {
  beforeEach(() => {
    useInterpretation.getState().set({ linkAudio: false, instrument: 'voice', level: 'medium', transpose: 0, capo: 'auto', vocalRange: null, notation: 'both' });
    useLibrary.setState({ songs: {}, scores: {}, selectedId: null });
  });

  it('switches instrument and level from the big buttons', () => {
    render(<InterpretationPanel />);
    fireEvent.click(screen.getByTestId('instrument-guitar'));
    expect(useInterpretation.getState().instrument).toBe('guitar');
    expect(screen.getByTestId('instrument-guitar').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('capo')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Easy' }));
    expect(useInterpretation.getState().level).toBe('easy');
    expect(screen.getByText(/automatic capo/)).toBeTruthy();
  });

  it('shows the resulting key and the automatic capo for the selected song', () => {
    act(() => useLibrary.setState({ songs: { [song.id]: song }, scores: { [song.id]: score }, selectedId: song.id }));
    render(<InterpretationPanel />);
    expect(screen.getByTestId('key-name').textContent).toBe('B♭ major');
    fireEvent.click(screen.getByTestId('transpose-up'));
    fireEvent.click(screen.getByTestId('transpose-up'));
    expect(useInterpretation.getState().transpose).toBe(2);
    expect(screen.getByTestId('key-name').textContent).toBe('C major');
    fireEvent.click(screen.getByTestId('instrument-guitar'));
    fireEvent.click(screen.getByRole('radio', { name: 'Easy' }));
    expect(screen.getByTestId('capo-info').textContent).toMatch(/^Auto: (no capo|capo \d)/);
    fireEvent.click(screen.getByRole('radio', { name: '5' }));
    expect(useInterpretation.getState().capo).toBe(5);
    expect(screen.getByTestId('capo-info').textContent).toMatch(/capo 5/);
  });

  it('fits the melody to a vocal range', () => {
    act(() => useLibrary.setState({ songs: { [song.id]: song }, scores: { [song.id]: score }, selectedId: song.id }));
    render(<InterpretationPanel />);
    fireEvent.change(screen.getByTestId('vocal-range'), { target: { value: 'Baritone' } });
    expect(useInterpretation.getState().vocalRange?.label).toBe('Baritone');
    fireEvent.click(screen.getByTestId('fit-range'));
    expect(Math.abs(useInterpretation.getState().transpose)).toBeLessThanOrEqual(6);
    expect(screen.getByTestId('range-info').textContent).toMatch(/fits your range/);
  });

  it('suggests a key change only while notes are outside the range', () => {
    act(() => useLibrary.setState({ songs: { [song.id]: song }, scores: { [song.id]: score }, selectedId: song.id }));
    render(<InterpretationPanel />);
    // The melody (around B♭4) sits inside the soprano range as written: no key change is suggested.
    fireEvent.change(screen.getByTestId('vocal-range'), { target: { value: 'Soprano' } });
    expect(screen.getByTestId('range-info').textContent).toMatch(/fits your range/);
    expect(screen.getByTestId('range-info').textContent).not.toMatch(/key change/);
    fireEvent.click(screen.getByTestId('fit-range'));
    expect(useInterpretation.getState().transpose).toBe(0);
  });

  it('only offers tab for fretted instruments', () => {
    render(<InterpretationPanel />);
    const tab = screen.getAllByRole('radio', { name: 'Tab' })[0] as HTMLButtonElement;
    expect(tab.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('instrument-bass'));
    expect((screen.getAllByRole('radio', { name: 'Tab' })[0] as HTMLButtonElement).disabled).toBe(false);
  });
});
