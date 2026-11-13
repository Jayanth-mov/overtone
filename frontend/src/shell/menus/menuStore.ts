/**
 * Menu entries shared by the menu bar, panel menus and context menus, plus
 * the store behind the single context-menu layer (src/shell/menus/MenuLayer.tsx).
 */
import type { ReactNode } from 'react';
import { create } from 'zustand';
import { runCommand } from '../commands';
import type { ResolvedMenuItem } from '../menuModel';

export interface MenuEntry {
  type?: 'item' | 'separator' | 'submenu' | 'header';
  key?: string;
  label?: string;
  /** Shortcut in command syntax ("Mod+I"); rendered with formatShortcut. */
  shortcut?: string;
  checked?: boolean;
  disabled?: boolean;
  danger?: boolean;
  icon?: ReactNode;
  run?: () => void | Promise<void>;
  items?: MenuEntry[];
}

export interface ContextMenuRequest {
  x: number;
  y: number;
  items: MenuEntry[];
  /** Optional accessible label. */
  label?: string;
  /** Called when the menu closes (for restoring focus or highlight). */
  onClose?: () => void;
}

interface ContextMenuState {
  menu: (ContextMenuRequest & { id: number }) | null;
}

let seq = 0;

export const useContextMenu = create<ContextMenuState>(() => ({ menu: null }));

/** Open a context menu at a viewport position (e.g. a mouse event's clientX/clientY). */
export function openContextMenu(req: ContextMenuRequest): void {
  const prev = useContextMenu.getState().menu;
  prev?.onClose?.();
  useContextMenu.setState({ menu: { ...req, id: ++seq } });
}

export function closeContextMenu(): void {
  const prev = useContextMenu.getState().menu;
  if (!prev) return;
  useContextMenu.setState({ menu: null });
  prev.onClose?.();
}

/** Convert resolved menu-bar items into renderable entries that run commands. */
export function entriesFromResolved(items: ResolvedMenuItem[]): MenuEntry[] {
  return items.map((it): MenuEntry => {
    switch (it.type) {
      case 'separator':
        return { type: 'separator', key: it.key };
      case 'header':
        return { type: 'header', key: it.key, label: it.label };
      case 'submenu':
        return {
          type: 'submenu',
          key: it.key,
          label: it.label,
          disabled: !it.enabled,
          items: entriesFromResolved(it.items ?? []),
        };
      default:
        return {
          type: 'item',
          key: it.key,
          label: it.label,
          shortcut: it.shortcut,
          checked: it.checked,
          disabled: !it.enabled,
          run: it.commandId ? () => void runCommand(it.commandId!) : undefined,
        };
    }
  });
}
