import { describe, expect, it } from 'vitest';
import type { Command } from './commands';
import { menuForCategory, resolveMenus, type ResolvedMenu, type ResolvedMenuItem } from './menuModel';

const cmd = (id: string, title: string, category?: string, extra: Partial<Command> = {}): Command => ({
  id,
  title,
  category,
  run: () => {},
  ...extra,
});

function labels(items: ResolvedMenuItem[]): string[] {
  return items.map((i) => (i.type === 'separator' ? '---' : i.type === 'header' ? `#${i.label}` : i.label));
}

function menu(menus: ResolvedMenu[], id: string): ResolvedMenu {
  const m = menus.find((x) => x.id === id);
  if (!m) throw new Error(`no menu ${id}`);
  return m;
}

describe('menuForCategory', () => {
  it('routes known categories and sends unknown ones to View', () => {
    expect(menuForCategory('Transport')).toBe('transport');
    expect(menuForCategory('playback')).toBe('transport');
    expect(menuForCategory('Practice')).toBe('transport');
    expect(menuForCategory('Zoom')).toBe('view');
    expect(menuForCategory('Export')).toBe('file');
    expect(menuForCategory('Something new')).toBe('view');
    expect(menuForCategory(undefined)).toBe('view');
  });
});

describe('resolveMenus', () => {
  const shell = [
    cmd('file.import', 'Import…', 'File', { shortcut: 'Mod+I' }),
    cmd('file.export.midi', 'Export MIDI', 'File', { enabled: () => false }),
    cmd('file.export.musicxml', 'Export MusicXML', 'File'),
    cmd('file.delete', 'Delete Song…', 'File'),
    cmd('edit.preferences', 'Preferences…', 'Edit', { shortcut: 'Mod+,' }),
    cmd('help.about', 'About Overtone', 'Help'),
    cmd('help.shortcuts', 'Keyboard Shortcuts', 'Help'),
    cmd('view.timeFormat.time', 'Time Display: Decimal', 'View', { checked: () => true }),
    cmd('view.timeFormat.bars', 'Time Display: Bars', 'View', { checked: () => false }),
    cmd('window.show.files', 'Show Files Panel', 'Window', { checked: () => true }),
  ];

  it('builds every top-level menu in order', () => {
    expect(resolveMenus(shell).map((m) => m.label)).toEqual(['Overtone', 'File', 'Edit', 'View', 'Transport', 'Window', 'Help']);
  });

  it('places template commands with label overrides, shortcuts and state', () => {
    const file = menu(resolveMenus(shell), 'file');
    expect(labels(file.items)).toEqual(['Import…', '---', 'Export', '---', 'Delete Song…']);
    const importItem = file.items[0];
    expect(importItem.shortcut).toBe('Mod+I');
    expect(importItem.commandId).toBe('file.import');
    const exportSub = file.items[2];
    expect(exportSub.type).toBe('submenu');
    expect(labels(exportSub.items!)).toEqual(['MIDI File…', 'MusicXML…']);
    expect(exportSub.items![0].enabled).toBe(false);
    expect(exportSub.enabled).toBe(true); // at least one child is enabled

    const view = menu(resolveMenus(shell), 'view');
    const time = view.items.find((i) => i.label === 'Time Display')!;
    expect(time.items!.map((i) => [i.label, i.checked])).toEqual([
      ['Decimal (m:ss.mmm)', true],
      ['Bars and Beats', false],
    ]);
    const windowMenu = menu(resolveMenus(shell), 'window');
    expect(windowMenu.items.find((i) => i.commandId === 'window.show.files')?.label).toBe('Files');
  });

  it('omits missing template commands and tidies separators', () => {
    const edit = menu(resolveMenus(shell), 'edit');
    // Only Preferences exists: no leading/trailing/double separators.
    expect(labels(edit.items)).toEqual(['Preferences…']);
  });

  it('shows a disabled placeholder in an empty Transport menu', () => {
    const transport = menu(resolveMenus(shell), 'transport');
    expect(transport.items).toHaveLength(1);
    expect(transport.items[0].enabled).toBe(false);
    expect(transport.items[0].commandId).toBeUndefined();
  });

  it('lists other modules’ commands by category, with headers for foreign categories', () => {
    const all = [
      ...shell,
      cmd('transport.play', 'Play/Pause', 'Transport', { shortcut: 'Space' }),
      cmd('transport.stop', 'Stop', 'Transport'),
      cmd('practice.start', 'Start Practice', 'Practice'),
      cmd('view.zoomIn', 'Zoom In', 'View', { shortcut: '=' }),
      cmd('sheet.transposeUp', 'Transpose Up', 'Sheet'),
      cmd('view.timeFormat.toggle', 'Time Display: Bars & Beats', 'View'),
    ];
    const menus = resolveMenus(all);
    expect(labels(menu(menus, 'transport').items)).toEqual(['Play/Pause', 'Stop', '---', '#Practice', 'Start Practice']);
    const view = labels(menu(menus, 'view').items);
    expect(view).toContain('Zoom In'); // template slot for the editor's zoom
    expect(view).toContain('#Sheet');
    expect(view).toContain('Transpose Up');
    // Toggles duplicated by explicit menu items stay out of the menus.
    expect(view).not.toContain('Time Display: Bars & Beats');
  });

  it('never lists a command twice', () => {
    const all = [...shell, cmd('file.extra', 'Reveal in Finder', 'File'), cmd('file.extra2', 'Duplicate', 'Library')];
    const ids: string[] = [];
    const walk = (items: ResolvedMenuItem[]) =>
      items.forEach((i) => {
        if (i.commandId) ids.push(i.commandId);
        if (i.items) walk(i.items);
      });
    for (const m of resolveMenus(all)) if (m.id !== 'app' && m.id !== 'help' && m.id !== 'edit') walk(m.items);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('file.extra');
    expect(ids).toContain('file.extra2');
  });

  it('evaluates enabled/checked defensively', () => {
    const broken = [
      cmd('file.import', 'Import…', 'File', {
        enabled: () => {
          throw new Error('boom');
        },
      }),
    ];
    const file = menu(resolveMenus(broken), 'file');
    expect(file.items[0].enabled).toBe(false);
  });
});
