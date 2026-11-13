/** Properties panel: Rename Song… focus handling and the quick-fix notes. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const h = vi.hoisted(() => ({
  engine: {
    load: vi.fn(async () => {}),
    unload: vi.fn(),
    addStems: vi.fn(async () => {}),
    getState: () => ({ songId: null, loaded: false, loading: false, availableStems: [] as string[] }),
    setBeatGrid: vi.fn(),
    setGuideNotes: vi.fn(),
  },
}));
vi.mock('../../audio/engine', () => ({ engine: h.engine }));
vi.mock('../../api/client', () => ({ api: { getScore: vi.fn(async () => null) }, subscribeEvents: () => () => {} }));

import PropertiesPanel from './PropertiesPanel';
import { useLibrary } from '../../state/library';
import { useUi } from '../../state/ui';
import { DEFAULT_OVERRIDES } from '../../score/types';
import { makeScore, makeSong } from '../../shell/testing/fixtures';

const song = makeSong({ id: 's1', title: 'Golden Hour', created_at: '2026-11-10T00:00:00Z' });
const titleField = () => screen.queryByRole('textbox', { name: 'Title' });

beforeEach(() => {
  localStorage.clear();
  useUi.setState({ renameRequest: 0 });
  useLibrary.setState({ songs: { s1: song }, order: ['s1'], selectedId: 's1', scores: { s1: makeScore({ songId: 's1', bpm: 96 }) } });
});

describe('<PropertiesPanel>', () => {
  it('Rename Song… focuses the title, opening the Song section when it was collapsed', async () => {
    localStorage.setItem('overtone.section.props.song', '0');
    render(<PropertiesPanel />);
    expect(titleField()).toBeNull();
    act(() => useUi.getState().requestRename());
    await vi.waitFor(() => expect(document.activeElement).toBe(titleField()));
  });

  it('honours a rename request made just before the panel mounted (it had to be opened first)', async () => {
    useUi.getState().requestRename();
    render(<PropertiesPanel />);
    await vi.waitFor(() => expect(document.activeElement).toBe(titleField()));
  });

  it('ignores an old rename request when it mounts later', async () => {
    useUi.setState({ renameRequest: Date.now() - 60_000 });
    render(<PropertiesPanel />);
    await new Promise((r) => setTimeout(r, 50));
    expect(document.activeElement).not.toBe(titleField());
  });

  it('Escape cancels a title edit without saving it; Enter saves', async () => {
    const patch = vi.spyOn(useLibrary.getState(), 'patch').mockResolvedValue();
    render(<PropertiesPanel />);
    const field = titleField() as HTMLInputElement;
    act(() => field.focus());
    fireEvent.change(field, { target: { value: '?' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    // Left at once (nothing typed afterwards can land in it) with the saved title back.
    expect(document.activeElement).not.toBe(field);
    expect(field.value).toBe('Golden Hour');
    await new Promise((r) => setTimeout(r, 20));
    expect(patch).not.toHaveBeenCalled();

    act(() => field.focus());
    fireEvent.change(field, { target: { value: 'Golden Hour (live)' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await vi.waitFor(() => expect(patch).toHaveBeenCalledWith('s1', { title: 'Golden Hour (live)' }));
    expect(patch).toHaveBeenCalledOnce();
  });

  it('offers Reset only for its own fixes; chord and lyric edits are listed separately', () => {
    const edited = { ...song, overrides: { ...DEFAULT_OVERRIDES, chord_edits: [{ tick: 0, symbol: 'Am' }] } };
    useLibrary.setState({ songs: { s1: edited } });
    const { rerender } = render(<PropertiesPanel />);
    expect(screen.queryByTestId('quickfix-note')).toBeNull();
    expect(screen.getByText(/1 chord edit applied/)).toBeTruthy();

    useLibrary.setState({ songs: { s1: { ...edited, overrides: { ...edited.overrides, tempo_multiplier: 0.5 } } } });
    rerender(<PropertiesPanel />);
    expect(screen.getByTestId('quickfix-note').textContent).toContain('Quick fixes are applied');
    expect(screen.getByRole('button', { name: /Reset/ })).toBeTruthy();
  });

  it('shows a key override that the menu spells differently', () => {
    useLibrary.setState({ songs: { s1: { ...song, overrides: { ...DEFAULT_OVERRIDES, key: { tonic: 'Gb', mode: 'major' } } } } });
    render(<PropertiesPanel />);
    const select = screen.getByLabelText('Key override') as HTMLSelectElement;
    expect(select.value).toBe('Gb:major');
    expect(select.selectedOptions[0].textContent).toBe('G♭ major');
  });
});
