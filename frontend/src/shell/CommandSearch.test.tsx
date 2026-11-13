import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CommandSearch, paletteRows } from './CommandSearch';
import { registerCommands, type Command } from './commands';
import { useUi } from '../state/ui';

const make = (id: string, title: string, category: string, extra: Partial<Command> = {}): Command => ({
  id,
  title,
  category,
  run: vi.fn(),
  ...extra,
});

describe('paletteRows', () => {
  const cmds = [
    make('file.import', 'Import…', 'File', { keywords: ['open'] }),
    make('file.export.midi', 'Export MIDI', 'File'),
    make('help.about', 'About Overtone', 'Help'),
    make('transport.play', 'Play/Pause', 'Transport'),
    make('shell.palette', 'Command Palette…', 'Help'),
  ];

  it('lists recent commands first, then everything grouped by category', () => {
    const rows = paletteRows('', cmds, ['help.about']);
    expect(rows[0]).toMatchObject({ group: 'Recently used' });
    expect(rows[0].cmd.id).toBe('help.about');
    expect(rows.map((r) => r.cmd.id)).not.toContain('shell.palette'); // the palette does not list itself
    expect(rows.filter((r) => r.group).map((r) => r.group)).toEqual(['Recently used', 'File', 'Transport']);
  });

  it('keeps older recently used commands in their category instead of dropping them', () => {
    const many = Array.from({ length: 10 }, (_, i) => make(`view.cmd${i}`, `View Command ${i}`, 'View'));
    const recent = many.map((c) => c.id); // ten recent commands, only six are listed as recent
    const rows = paletteRows('', many, recent);
    expect(rows.filter((r) => r.group === 'Recently used')).toHaveLength(1);
    expect(rows.slice(0, 6).map((r) => r.cmd.id)).toEqual(recent.slice(0, 6));
    // Every command is listed exactly once.
    expect(rows.map((r) => r.cmd.id).sort()).toEqual([...recent].sort());
    expect(rows[6]).toMatchObject({ group: 'View' });
  });

  it('ranks fuzzy matches and searches keywords', () => {
    expect(paletteRows('exmid', cmds, [])[0].cmd.id).toBe('file.export.midi');
    expect(paletteRows('open', cmds, [])[0].cmd.id).toBe('file.import');
    expect(paletteRows('zzz', cmds, [])).toEqual([]);
  });
});

describe('<CommandSearch>', () => {
  let off: () => void;
  let about: Command;
  let disabled: Command;

  beforeEach(() => {
    about = make('help.about', 'About Overtone', 'Help');
    disabled = make('file.export.midi', 'Export MIDI', 'File', { enabled: () => false });
    off = registerCommands([about, disabled, make('file.import', 'Import…', 'File')]);
    useUi.setState({ paletteOpen: false });
  });
  afterEach(() => off());

  it('opens on focus, filters as you type and runs the highlighted command with Enter', async () => {
    render(<CommandSearch />);
    const input = screen.getByRole('combobox', { name: 'Search commands' });
    act(() => input.focus());
    expect(useUi.getState().paletteOpen).toBe(true);
    fireEvent.change(input, { target: { value: 'abt' } });
    const options = screen.getAllByRole('option');
    expect(options[0].textContent).toContain('About Overtone');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(useUi.getState().paletteOpen).toBe(false);
    await vi.waitFor(() => expect(about.run).toHaveBeenCalledOnce());
  });

  it('moves the highlight with the arrow keys and refuses disabled commands', async () => {
    render(<CommandSearch />);
    const input = screen.getByRole('combobox', { name: 'Search commands' });
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'export' } });
    const first = screen.getAllByRole('option')[0];
    expect(first.getAttribute('aria-disabled')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter' });
    await new Promise((r) => setTimeout(r, 0));
    expect(disabled.run).not.toHaveBeenCalled();
    expect(useUi.getState().paletteOpen).toBe(true); // still open: nothing ran

    fireEvent.change(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getAllByRole('option')[1].getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(useUi.getState().paletteOpen).toBe(false);
  });
});
