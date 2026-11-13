/**
 * The docking workspace (dockview). Panels come from src/panels/registry.ts and
 * render through React portals into dockview's content elements, inside one
 * React root (so context, StrictMode and HMR behave normally).
 *
 * - One layout per workspace, persisted to localStorage on every change.
 * - Switching workspaces or resetting a layout keeps open panels mounted
 *   (fromJSON with reuseExistingPanels).
 * - Reacts to useUi: workspace, focusRequest (open + focus a panel), layoutReset.
 */
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  createDockview,
  type DockviewApi,
  type DockviewTheme,
  type IContentRenderer,
  type IWatermarkRenderer,
  type SerializedDockview,
} from 'dockview';
import { useUi, type WorkspaceId } from '../../state/ui';
import type { PanelId } from '../../panels/registry';
import { addPortal, bumpDockVersion, isPanelId, removePortal, useDock } from './dockStore';
import {
  applyRenderPolicy,
  buildDefaultLayout,
  clearSavedLayout,
  loadSavedLayout,
  placePanel,
  saveLayout,
  serializeDefaultLayout,
} from './layouts';
import { openPanelMenu } from './panelMenu';
import { PanelFrame } from './PanelFrame';
import { OvertoneTab, TAB_COMPONENT } from './tabRenderer';

export const OVERTONE_DOCK_THEME: DockviewTheme = {
  name: 'overtone',
  className: 'dockview-theme-overtone',
  colorScheme: 'dark',
  gap: 3, // keep in sync with --ot-dock-gap
  dndOverlayMounting: 'relative',
  dndPanelOverlay: 'content',
  dndTabIndicator: 'line',
  dndOverlayBorder: '1px solid var(--ot-accent)',
  tabGroupIndicator: 'none',
};

let rendererSeq = 0;

function createContentRenderer(name: string): IContentRenderer {
  const element = document.createElement('div');
  element.className = 'ot-dock-content';
  const key = `panel-${++rendererSeq}`;
  return {
    element,
    init() {
      if (isPanelId(name)) {
        element.dataset.panel = name;
        addPortal({ key, panelId: name, element });
      } else {
        element.textContent = `Unknown panel “${name}”`;
      }
    },
    dispose() {
      removePortal(key);
    },
  };
}

class Watermark implements IWatermarkRenderer {
  readonly element: HTMLElement;
  constructor() {
    this.element = document.createElement('div');
    this.element.className = 'ot-dock-watermark';
    const text = document.createElement('div');
    text.textContent = 'No panels are open in this workspace.';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Reset Layout';
    button.addEventListener('click', () => useUi.getState().resetLayout());
    this.element.append(text, button);
  }
  init() {}
}

let lastFocusNonce = 0;

/**
 * A panel calling the native `scrollIntoView` (a cursor or highlighted row
 * following playback) scrolls every scrollable ancestor, including dockview's
 * own boxes, which are `overflow: hidden` but still scrollable from script, and
 * the page itself. That slides whole panel groups (or the app) out of place.
 * Undo any such scroll as it happens: only a panel's own scrollers, and
 * dockview's tab strips, may scroll.
 */
export function installScrollGuard(host: HTMLElement): () => void {
  const onScroll = (e: Event) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const isPanelHost = target.classList.contains('ot-dock-content');
    // Inside a panel: the panel's own scroller.
    if (!isPanelHost && target.closest('.ot-dock-content')) return;
    // Structural boxes contain panel hosts; anything else (tab strips) scrolls freely.
    if (!isPanelHost && !target.querySelector('.ot-dock-content')) return;
    if (target.scrollTop !== 0) target.scrollTop = 0;
    if (target.scrollLeft !== 0) target.scrollLeft = 0;
  };
  // The page never scrolls: everything lives in the fixed-size workspace.
  const onPageScroll = () => {
    const page = document.scrollingElement;
    if (page && (page.scrollTop !== 0 || page.scrollLeft !== 0)) page.scrollTo(0, 0);
  };
  host.addEventListener('scroll', onScroll, true); // scroll does not bubble; capture sees descendants
  window.addEventListener('scroll', onPageScroll);
  return () => {
    host.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('scroll', onPageScroll);
  };
}

export function DockWorkspace() {
  const hostRef = useRef<HTMLDivElement>(null);
  const portals = useDock((s) => s.portals);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const api: DockviewApi = createDockview(host, {
      theme: OVERTONE_DOCK_THEME,
      defaultTabComponent: TAB_COMPONENT,
      createComponent: ({ name }) => createContentRenderer(name),
      createTabComponent: ({ name }) => (name === TAB_COMPONENT ? new OvertoneTab(openPanelMenu) : undefined),
      createWatermarkComponent: () => new Watermark(),
      tabGroupAccent: 'off',
      floatingGroupBounds: 'boundedWithinViewport',
      floatingGroupDragHandle: 'tabbar',
      noPanelsOverlay: 'watermark',
    });
    useDock.setState({ api });

    let workspace: WorkspaceId = useUi.getState().workspace;
    let loading = false;
    let disposed = false;
    let saveTimer: ReturnType<typeof setTimeout> | null = null;

    const saveNow = () => {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = null;
      if (loading || disposed || api.totalPanels === 0) return;
      try {
        saveLayout(workspace, api.toJSON());
      } catch (err) {
        console.warn('could not save the layout', err);
      }
    };
    const scheduleSave = () => {
      if (loading || disposed) return;
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(saveNow, 400);
    };

    const applyLayout = (layout: SerializedDockview | null, ws: WorkspaceId): boolean => {
      if (!layout) return false;
      try {
        api.fromJSON(layout, { reuseExistingPanels: true });
        return api.totalPanels > 0;
      } catch (err) {
        console.warn(`the saved ${ws} layout could not be restored; using the default`, err);
        return false;
      }
    };

    const loadWorkspace = (ws: WorkspaceId, opts: { fresh?: boolean } = {}) => {
      loading = true;
      try {
        if (api.hasMaximizedGroup()) api.exitMaximizedGroup();
        const restored = !opts.fresh && applyLayout(loadSavedLayout(ws), ws);
        if (!restored) {
          clearSavedLayout(ws);
          const ok = applyLayout(serializeDefaultLayout(ws, api.width, api.height, OVERTONE_DOCK_THEME), ws);
          if (!ok) buildDefaultLayout(api, ws);
        }
        applyRenderPolicy(api);
      } finally {
        loading = false;
      }
      workspace = ws;
      bumpDockVersion();
      saveNow();
    };

    const focusPanel = (id: PanelId) => {
      const panel = api.getPanel(id) ?? placePanel(api, id);
      if (panel.group.api.location.type === 'grid' && api.hasMaximizedGroup() && !panel.api.isMaximized()) {
        api.exitMaximizedGroup();
      }
      panel.api.setActive();
      bumpDockVersion();
    };

    // Size the grid now (the ResizeObserver fires later) so default layouts are sized correctly.
    const rect = host.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) api.layout(Math.round(rect.width), Math.round(rect.height), true);
    loadWorkspace(workspace);

    const pending = useUi.getState().focusRequest;
    if (pending && pending.nonce !== lastFocusNonce) {
      lastFocusNonce = pending.nonce;
      focusPanel(pending.panel);
    }

    const disposables = [
      api.onDidLayoutChange(() => {
        scheduleSave();
        bumpDockVersion();
      }),
      api.onDidActivePanelChange(() => bumpDockVersion()),
      api.onDidMaximizedGroupChange(() => bumpDockVersion()),
    ];

    const unsubscribeUi = useUi.subscribe((state, prev) => {
      if (state.workspace !== prev.workspace && state.workspace !== workspace) {
        saveNow();
        loadWorkspace(state.workspace);
      }
      if (state.layoutReset && state.layoutReset !== prev.layoutReset) {
        clearSavedLayout(state.layoutReset.workspace);
        loadWorkspace(workspace, { fresh: true });
      }
      if (state.focusRequest && state.focusRequest !== prev.focusRequest && state.focusRequest.nonce !== lastFocusNonce) {
        lastFocusNonce = state.focusRequest.nonce;
        focusPanel(state.focusRequest.panel);
      }
    });

    const onHide = () => {
      if (document.visibilityState === 'hidden') saveNow();
    };
    window.addEventListener('beforeunload', saveNow);
    document.addEventListener('visibilitychange', onHide);
    const removeScrollGuard = installScrollGuard(host);

    return () => {
      saveNow();
      disposed = true;
      removeScrollGuard();
      unsubscribeUi();
      window.removeEventListener('beforeunload', saveNow);
      document.removeEventListener('visibilitychange', onHide);
      disposables.forEach((d) => d.dispose());
      api.dispose();
      useDock.setState({ api: null, portals: [], activePanel: null, maximized: false });
    };
  }, []);

  return (
    <div ref={hostRef} className="ot-dock-host" data-testid="dock">
      {portals.map((p) => createPortal(<PanelFrame id={p.panelId} />, p.element, p.key))}
    </div>
  );
}
