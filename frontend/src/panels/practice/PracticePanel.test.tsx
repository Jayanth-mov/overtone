import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { demoScore, fixtureSong } from '../../practice/dev/fixtures';
import { practice } from '../../practice/session';
import { useInterpretation } from '../../state/interpretation';
import { useLibrary } from '../../state/library';
import { usePractice } from '../../state/practice';
import PracticePanel from './PracticePanel';

const score = demoScore('panel-song');
const song = fixtureSong('panel-song', score.duration_s);

function selectSong() {
  act(() => {
    useLibrary.setState({ songs: { [song.id]: song }, order: [song.id], scores: { [song.id]: score }, selectedId: song.id });
  });
}

describe('PracticePanel', () => {
  beforeEach(() => {
    localStorage.clear();
    useInterpretation.getState().set({ instrument: 'voice', level: 'medium', transpose: 0, capo: 'auto', vocalRange: null });
    usePractice.getState().setSettings({ resultsOpen: false, hand: 'both' });
  });
  afterEach(() => {
    act(() => useLibrary.setState({ songs: {}, order: [], scores: {}, selectedId: null }));
  });

  it('asks for a song when none is selected', () => {
    render(<PracticePanel />);
    expect(screen.getByTestId('practice-empty').textContent).toContain('Select a song in Files');
    expect(screen.getByTestId('practice-start')).toHaveProperty('disabled', true);
  });

  it('shows the sing lane with targets from the arrangement', () => {
    render(<PracticePanel />);
    selectSong();
    expect(screen.getByTestId('practice-sing-lane')).toBeTruthy();
    expect(practice.mode).toBe('sing');
    expect(practice.singTargets.length).toBe(score.melody.length);
    expect(screen.getByRole('group', { name: 'Pitch tolerance' }).textContent).toContain('Normal');
    // No audio loaded in the test DOM: start stays disabled and says why.
    const start = screen.getByTestId('practice-start');
    expect(start).toHaveProperty('disabled', true);
    expect(start.getAttribute('title')).toMatch(/loading/i);
  });

  it('switches mode through the interpretation instrument', () => {
    render(<PracticePanel />);
    selectSong();
    fireEvent.click(screen.getByRole('button', { name: /Piano/ }));
    expect(useInterpretation.getState().instrument).toBe('piano');
    expect(screen.getByTestId('practice-piano-roll')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Hand to practice' })).toBeTruthy();
    // happy-dom has no Web MIDI: the setup bar says so instead of offering a picker.
    expect(screen.getByTestId('practice-midi-status').textContent).toMatch(/no Web MIDI/i);
    fireEvent.click(screen.getByRole('button', { name: /Guitar/ }));
    expect(useInterpretation.getState().instrument).toBe('guitar');
    expect(screen.getByTestId('practice-guitar')).toBeTruthy();
    expect(practice.chordTargets.length).toBeGreaterThan(0);
  });

  it('reminds about headphones only in the microphone modes', () => {
    render(<PracticePanel />);
    selectSong();
    expect(screen.getByTestId('practice-headphones')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Piano/ }));
    // Speaker bleed cannot disturb a MIDI keyboard.
    expect(screen.queryByTestId('practice-headphones')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Guitar/ }));
    expect(screen.getByTestId('practice-headphones')).toBeTruthy();
  });

  it('explains that bass is not a practice mode', () => {
    act(() => useInterpretation.getState().set({ instrument: 'bass' }));
    render(<PracticePanel />);
    selectSong();
    expect(screen.getByTestId('practice-empty').textContent).toContain('Bass practice is not available');
    fireEvent.click(screen.getAllByRole('button', { name: /Sing/ })[0]);
    expect(useInterpretation.getState().instrument).toBe('voice');
  });

  it('opens the results pane with one row per section', () => {
    render(<PracticePanel />);
    selectSong();
    fireEvent.click(screen.getByTestId('practice-results-toggle'));
    const table = screen.getByTestId('practice-sections');
    expect(table.textContent).toContain('Verse');
    expect(table.textContent).toContain('Chorus');
    expect(screen.getByTestId('practice-results').textContent).toContain('No take yet');
  });

  it('remembers settings between sessions', () => {
    render(<PracticePanel />);
    selectSong();
    fireEvent.click(screen.getByRole('button', { name: 'Strict' }));
    expect(usePractice.getState().tolerance).toBe('strict');
    expect(JSON.parse(localStorage.getItem('overtone.practice.v1') ?? '{}').tolerance).toBe('strict');
  });
});
