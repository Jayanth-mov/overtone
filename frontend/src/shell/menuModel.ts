/**
 * Menu bar model: a fixed template for the shell's own commands plus dynamic
 * sections that list every other registered command, routed to a menu by its
 * category ("Transport" commands from the audio engine land in Transport,
 * "View" zoom commands from the editor land in View, and so on).
 *
 * Pure: `resolveMenus` takes the command list and returns what to render, with
 * enabled/checked state evaluated at call time (i.e. when a menu opens).
 */
import { PANELS, type PanelId } from '../panels/registry';
import { isCommandChecked, isCommandEnabled, type Command } from './commands';

export type MenuId = 'app' | 'file' | 'edit' | 'view' | 'transport' | 'window' | 'help';

export type MenuTemplateItem =
  | { type: 'command'; id: string; label?: string }
  | { type: 'separator' }
  | { type: 'submenu'; label: string; items: MenuTemplateItem[] }
  /** Placeholder for the dynamic commands routed to this menu. */
  | { type: 'dynamic' }
  /** Disabled line shown only when the menu would otherwise be empty. */
  | { type: 'empty'; label: string };

export interface MenuTemplate {
  id: MenuId;
  label: string;
  items: MenuTemplateItem[];
}

export interface ResolvedMenuItem {
  type: 'item' | 'separator' | 'submenu' | 'header';
  key: string;
  label: string;
  /** Command id for 'item' rows. */
  commandId?: string;
  shortcut?: string;
  checked?: boolean;
  enabled: boolean;
  items?: ResolvedMenuItem[];
}

export interface ResolvedMenu {
  id: MenuId;
  label: string;
  items: ResolvedMenuItem[];
}

const cmd = (id: string, label?: string): MenuTemplateItem => ({ type: 'command', id, label });
const sep: MenuTemplateItem = { type: 'separator' };
const sub = (label: string, items: MenuTemplateItem[]): MenuTemplateItem => ({ type: 'submenu', label, items });
const dynamic: MenuTemplateItem = { type: 'dynamic' };
const empty = (label: string): MenuTemplateItem => ({ type: 'empty', label });

/** Panels in Window-menu order (their "show" commands are `window.show.<id>`). */
export const PANEL_MENU_ORDER: PanelId[] = [
  'editor',
  'mixer',
  'sheet',
  'chords',
  'practice',
  'files',
  'properties',
  'markers',
  'playbackFx',
  'history',
  'interpretation',
  'levels',
  'selection',
];

export const MENU_TEMPLATE: MenuTemplate[] = [
  {
    id: 'app',
    label: 'Overtone',
    items: [cmd('help.about', 'About Overtone'), sep, cmd('edit.preferences'), cmd('help.shortcuts'), cmd('shell.palette')],
  },
  {
    id: 'file',
    label: 'File',
    items: [
      cmd('file.import'),
      sep,
      sub('Export', [
        cmd('file.export.midi', 'MIDI File…'),
        cmd('file.export.musicxml', 'MusicXML…'),
        cmd('file.export.chordpro', 'ChordPro Text…'),
        cmd('file.export.chordproShown', 'ChordPro As Shown (Transposed)…'),
      ]),
      sep,
      cmd('file.rerun'),
      cmd('file.cancel'),
      sep,
      cmd('file.delete'),
      dynamic,
    ],
  },
  {
    id: 'edit',
    label: 'Edit',
    items: [
      dynamic,
      sep,
      // Selection commands registered by the editor module (omitted when absent).
      cmd('view.selectAll'),
      cmd('view.selectNone'),
      cmd('view.snap'),
      sep,
      cmd('edit.songProperties'),
      sep,
      cmd('edit.preferences'),
    ],
  },
  {
    id: 'view',
    label: 'View',
    items: [
      cmd('view.mode.waveform'),
      cmd('view.mode.multitrack'),
      sep,
      // Zoom, spectral and lane commands come from the editor module when it is loaded.
      cmd('view.zoomIn'),
      cmd('view.zoomOut'),
      cmd('view.zoomFull'),
      cmd('view.zoomSelection'),
      sep,
      sub('Spectral Display', [
        cmd('view.spectral.off'),
        cmd('view.spectral.split'),
        cmd('view.spectral.only'),
        sep,
        cmd('view.spectral.toggle', 'Cycle Spectral Display'),
      ]),
      sub('Time Display', [cmd('view.timeFormat.time', 'Decimal (m:ss.mmm)'), cmd('view.timeFormat.bars', 'Bars and Beats')]),
      sub('Lanes', [
        cmd('view.lane.sections', 'Sections'),
        cmd('view.lane.chords', 'Chords'),
        cmd('view.lane.beats', 'Bar/Beat Grid'),
        cmd('view.lane.lyrics', 'Lyrics'),
      ]),
      sep,
      cmd('view.followPlayhead'),
      dynamic,
    ],
  },
  { id: 'transport', label: 'Transport', items: [dynamic, empty('No transport controls yet')] },
  {
    id: 'window',
    label: 'Window',
    items: [
      sub('Workspace', [
        cmd('window.workspace.default', 'Default'),
        cmd('window.workspace.arrange', 'Arrange'),
        cmd('window.workspace.practice', 'Practice'),
        sep,
        cmd('window.resetLayout'),
        cmd('window.resetAllLayouts'),
      ]),
      cmd('window.maximize'),
      sep,
      ...PANEL_MENU_ORDER.map((p) => cmd(`window.show.${p}`, PANELS[p].title)),
      dynamic,
    ],
  },
  { id: 'help', label: 'Help', items: [cmd('help.shortcuts'), cmd('shell.palette'), sep, cmd('help.about', 'About Overtone'), dynamic] },
];

/**
 * Commands kept out of the menus because the menus already offer the same
 * choice explicitly (they stay in the palette and keep their shortcuts):
 * the editor's two-state toggles duplicate the checked radio items above.
 */
export const HIDDEN_FROM_MENUS = new Set(['view.timeFormat.toggle', 'view.mode.toggle']);

/** Category (case-insensitive) → menu for commands not placed by the template. */
const CATEGORY_MENU: Record<string, MenuId> = {
  file: 'file',
  import: 'file',
  export: 'file',
  library: 'file',
  song: 'file',
  edit: 'edit',
  selection: 'edit',
  marker: 'edit',
  markers: 'edit',
  view: 'view',
  zoom: 'view',
  editor: 'view',
  display: 'view',
  lanes: 'view',
  sheet: 'view',
  notation: 'view',
  interpretation: 'view',
  chords: 'view',
  transport: 'transport',
  playback: 'transport',
  audio: 'transport',
  loop: 'transport',
  metronome: 'transport',
  mixer: 'transport',
  practice: 'transport',
  window: 'window',
  workspace: 'window',
  panels: 'window',
  layout: 'window',
  help: 'help',
};

/** Which menu a dynamic command belongs to. Unknown categories go to View. */
export function menuForCategory(category: string | undefined): MenuId {
  if (!category) return 'view';
  return CATEGORY_MENU[category.trim().toLowerCase()] ?? 'view';
}

function collectTemplateIds(items: MenuTemplateItem[], out: Set<string>) {
  for (const it of items) {
    if (it.type === 'command') out.add(it.id);
    else if (it.type === 'submenu') collectTemplateIds(it.items, out);
  }
}

/** Drop leading/trailing/double separators and empty headers. */
function tidy(items: ResolvedMenuItem[]): ResolvedMenuItem[] {
  const out: ResolvedMenuItem[] = [];
  for (const it of items) {
    if (it.type === 'separator') {
      if (out.length === 0 || out[out.length - 1].type === 'separator') continue;
    }
    out.push(it);
  }
  while (out.length && out[out.length - 1].type === 'separator') out.pop();
  // A header must be followed by at least one item.
  return out.filter((it, i) => it.type !== 'header' || (out[i + 1] && out[i + 1].type !== 'separator'));
}

function resolveCommand(c: Command, label?: string): ResolvedMenuItem {
  return {
    type: 'item',
    key: c.id,
    label: label ?? c.title,
    commandId: c.id,
    shortcut: c.shortcut,
    checked: c.checked ? isCommandChecked(c) : undefined,
    enabled: isCommandEnabled(c),
  };
}

function dynamicSection(menu: MenuTemplate, commands: Command[], templateIds: Set<string>): ResolvedMenuItem[] {
  const groups = new Map<string, Command[]>();
  for (const c of commands) {
    if (templateIds.has(c.id) || HIDDEN_FROM_MENUS.has(c.id) || menuForCategory(c.category) !== menu.id) continue;
    const key = c.category?.trim() || 'Other';
    const list = groups.get(key) ?? [];
    list.push(c);
    groups.set(key, list);
  }
  const out: ResolvedMenuItem[] = [];
  for (const [category, list] of groups) {
    out.push({ type: 'separator', key: `sep-dyn-${category}`, label: '', enabled: false });
    // Label the group unless it is simply this menu's own category.
    if (category.toLowerCase() !== menu.label.toLowerCase()) {
      out.push({ type: 'header', key: `hdr-${category}`, label: category, enabled: false });
    }
    for (const c of list) out.push(resolveCommand(c));
  }
  return out;
}

const isEmptyPlaceholder = (i: ResolvedMenuItem) => i.key.endsWith(':empty');

function resolveItems(
  menu: MenuTemplate,
  items: MenuTemplateItem[],
  byId: Map<string, Command>,
  commands: Command[],
  templateIds: Set<string>,
  path: string,
): ResolvedMenuItem[] {
  const out: ResolvedMenuItem[] = [];
  items.forEach((it, i) => {
    const key = `${path}.${i}`;
    switch (it.type) {
      case 'command': {
        const c = byId.get(it.id);
        if (c) out.push({ ...resolveCommand(c, it.label), key: `${key}:${c.id}` });
        break;
      }
      case 'separator':
        out.push({ type: 'separator', key, label: '', enabled: false });
        break;
      case 'submenu': {
        const children = tidy(resolveItems(menu, it.items, byId, commands, templateIds, key));
        if (children.some((c) => c.type === 'item' || c.type === 'submenu')) {
          out.push({
            type: 'submenu',
            key,
            label: it.label,
            enabled: children.some((c) => c.enabled),
            items: children,
          });
        }
        break;
      }
      case 'dynamic':
        out.push(...dynamicSection(menu, commands, templateIds));
        break;
      case 'empty':
        // Kept only when nothing else ends up in the menu (see resolveMenus).
        out.push({ type: 'item', key: `${key}:empty`, label: it.label, enabled: false });
        break;
    }
  });
  return out;
}

export function resolveMenus(commands: Command[], template: MenuTemplate[] = MENU_TEMPLATE): ResolvedMenu[] {
  const byId = new Map(commands.map((c) => [c.id, c]));
  const templateIds = new Set<string>();
  for (const m of template) collectTemplateIds(m.items, templateIds);
  return template.map((menu) => {
    const items = resolveItems(menu, menu.items, byId, commands, templateIds, menu.id);
    const hasContent = items.some((i) => (i.type === 'item' && !isEmptyPlaceholder(i)) || i.type === 'submenu');
    return {
      id: menu.id,
      label: menu.label,
      items: tidy(hasContent ? items.filter((i) => !isEmptyPlaceholder(i)) : items.filter(isEmptyPlaceholder)),
    };
  });
}
