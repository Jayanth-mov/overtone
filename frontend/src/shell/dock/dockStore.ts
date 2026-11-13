/**
 * Shared state of the docking workspace: the live dockview API, the React
 * portals that render panel components into dockview's DOM, and a version
 * counter bumped on every layout change (menus read open/closed state from it).
 */
import { create } from 'zustand';
import type { DockviewApi, IDockviewPanel } from 'dockview';
import { PANELS, type PanelId } from '../../panels/registry';

export interface PortalEntry {
  /** Unique per content renderer instance. */
  key: string;
  panelId: PanelId;
  element: HTMLElement;
}

interface DockState {
  api: DockviewApi | null;
  portals: PortalEntry[];
  /** Bumped whenever panels open/close/move or the active panel changes. */
  version: number;
  /** Panel id of the active (focused) panel, if any. */
  activePanel: PanelId | null;
  maximized: boolean;
}

export const useDock = create<DockState>(() => ({
  api: null,
  portals: [],
  version: 0,
  activePanel: null,
  maximized: false,
}));

export function isPanelId(id: string): id is PanelId {
  return Object.prototype.hasOwnProperty.call(PANELS, id);
}

export function addPortal(entry: PortalEntry): void {
  useDock.setState((s) => ({ portals: [...s.portals.filter((p) => p.key !== entry.key), entry] }));
}

export function removePortal(key: string): void {
  useDock.setState((s) => ({ portals: s.portals.filter((p) => p.key !== key) }));
}

export function getDockApi(): DockviewApi | null {
  return useDock.getState().api;
}

export function getPanel(id: PanelId): IDockviewPanel | undefined {
  return useDock.getState().api?.getPanel(id);
}

/** Is the panel part of the current layout (visible or a background tab)? */
export function isPanelOpen(id: PanelId): boolean {
  return !!getPanel(id);
}

/** Is the panel the visible tab of its group? */
export function isPanelVisible(id: PanelId): boolean {
  const p = getPanel(id);
  return !!p && p.api.isVisible;
}

export function bumpDockVersion(): void {
  const api = useDock.getState().api;
  const active = api?.activePanel?.id;
  useDock.setState((s) => ({
    version: s.version + 1,
    activePanel: active && isPanelId(active) ? active : null,
    maximized: api ? api.hasMaximizedGroup() : false,
  }));
}
