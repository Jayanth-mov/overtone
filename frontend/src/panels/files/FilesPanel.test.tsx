/** Files panel: opening songs with the mouse and the keyboard, and the row context menu. */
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
  api: { getScore: vi.fn(async () => null) },
}));
vi.mock('../../audio/engine', () => ({ engine: h.engine }));
vi.mock('../../api/client', () => ({ api: h.api, subscribeEvents: () => () => {} }));

import FilesPanel from './FilesPanel';
import { useLibrary } from '../../state/library';
import { closeContextMenu, useContextMenu } from '../../shell/menus/menuStore';
import { makeSong } from '../../shell/testing/fixtures';

const alpha = makeSong({ id: 'alpha', title: 'Alpha', created_at: '2026-11-10T00:00:00Z' });
const bravo = makeSong({ id: 'bravo', title: 'Bravo', created_at: '2026-11-11T00:00:00Z' });

const row = (id: string) => document.querySelector<HTMLTableRowElement>(`tr[data-song-id="${id}"]`)!;

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  useLibrary.setState({ songs: { alpha, bravo }, order: ['bravo', 'alpha'], selectedId: 'alpha', scores: {}, backend: 'online' });
  useContextMenu.setState({ menu: null });
});

describe('<FilesPanel>', () => {
  it('lists the library with its columns', () => {
    render(<FilesPanel />);
    expect(screen.getAllByRole('row')).toHaveLength(3); // header + 2 songs
    expect(row('bravo').textContent).toContain('Bravo');
    expect(row('bravo').textContent).toContain('44100 Hz');
    expect(row('alpha').getAttribute('aria-selected')).toBe('true');
  });

  it('right-click targets the row’s menu without opening (and loading) that song', () => {
    render(<FilesPanel />);
    fireEvent.mouseDown(row('bravo'), { button: 2 });
    fireEvent.contextMenu(row('bravo'), { clientX: 40, clientY: 50 });
    expect(useLibrary.getState().selectedId).toBe('alpha');
    expect(h.engine.load).not.toHaveBeenCalled();
    expect(useContextMenu.getState().menu).toMatchObject({ label: 'Bravo', x: 40, y: 50 });
    expect(row('bravo').classList.contains('is-context')).toBe(true);
    act(() => closeContextMenu());
    expect(row('bravo').classList.contains('is-context')).toBe(false);
  });

  it('the primary button and the arrow keys open songs', async () => {
    render(<FilesPanel />);
    fireEvent.mouseDown(row('bravo'), { button: 0 });
    expect(useLibrary.getState().selectedId).toBe('bravo');
    await vi.waitFor(() => expect(h.engine.load).toHaveBeenCalledWith('bravo', expect.anything()));
    fireEvent.keyDown(screen.getByLabelText('Songs'), { key: 'ArrowDown' });
    expect(useLibrary.getState().selectedId).toBe('alpha');
  });
});
