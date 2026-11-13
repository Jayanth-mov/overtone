/**
 * The "≡" panel menu (also on tab right-click), like Audition's:
 * Close Panel · Undock Panel · Close Other Panels in Group · Maximize/Restore.
 */
import type { DockviewApi } from 'dockview';
import { useUi } from '../../state/ui';
import { openContextMenu, type MenuEntry } from '../menus/menuStore';
import { getDockApi } from './dockStore';

export function panelMenuEntries(api: DockviewApi, panelId: string): MenuEntry[] {
  const panel = api.getPanel(panelId);
  if (!panel) return [];
  const group = panel.group;
  const location = group.api.location.type;
  const others = group.panels.filter((p) => p.id !== panel.id);
  const maximized = location === 'grid' && panel.api.isMaximized();
  return [
    { key: 'close', label: 'Close Panel', run: () => panel.api.close() },
    {
      key: 'undock',
      label: 'Undock Panel',
      disabled: location !== 'grid' || api.totalPanels < 2,
      run: () => {
        const width = Math.min(560, Math.max(320, Math.round(api.width * 0.3)));
        const height = Math.min(440, Math.max(240, Math.round(api.height * 0.4)));
        api.addFloatingGroup(panel, {
          width,
          height,
          x: Math.round((api.width - width) / 2),
          y: Math.round((api.height - height) / 3),
        });
      },
    },
    {
      key: 'close-others',
      label: 'Close Other Panels in Group',
      disabled: others.length === 0,
      run: () => others.forEach((p) => p.api.close()),
    },
    { type: 'separator', key: 'sep1' },
    {
      key: 'maximize',
      label: maximized ? 'Restore Panel Group' : 'Maximize Panel Group',
      shortcut: '`',
      disabled: location !== 'grid' || (!maximized && api.groups.length < 2),
      run: () => (maximized ? panel.api.exitMaximized() : panel.api.maximize()),
    },
    { type: 'separator', key: 'sep2' },
    { key: 'reset', label: 'Reset Workspace Layout', run: () => useUi.getState().resetLayout() },
  ];
}

export function openPanelMenu(panelId: string, at: { x: number; y: number }): void {
  const api = getDockApi();
  if (!api) return;
  api.getPanel(panelId)?.api.setActive();
  openContextMenu({ x: at.x, y: at.y, items: panelMenuEntries(api, panelId), label: 'Panel menu' });
}
