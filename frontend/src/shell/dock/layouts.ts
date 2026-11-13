/**
 * Default layouts for the three workspaces, panel placement when a closed
 * panel is reopened, and per-workspace layout persistence (localStorage).
 *
 *   Default   left column Files / Properties·Markers·Playback / History,
 *             center Editor·Mixer·Sheet·Chords & Lyrics·Practice,
 *             right Interpretation, bottom Levels | Selection/View
 *   Arrange   Sheet | Chords & Lyrics large, Editor strip below,
 *             Files/Properties/Markers left, Interpretation·Playback right
 *   Practice  Sheet over Practice, Interpretation·Playback right,
 *             Files·Markers left, Levels below
 */
import {
  createDockview,
  type AddPanelPositionOptions,
  type DockviewApi,
  type DockviewPanelRenderer,
  type DockviewTheme,
  type IDockviewPanel,
  type SerializedDockview,
} from 'dockview';
import { PANELS, PANEL_IDS, type PanelId } from '../../panels/registry';
import type { WorkspaceId } from '../../state/ui';

/**
 * Panels kept laid out while they are a background tab (hidden with
 * `visibility`, at the group's size, in dockview's overlay) instead of being
 * taken off the page. None today: every panel measures itself and redraws when
 * it is shown (the Sheet included, see panels/sheet/sheetView.ts
 * RedrawWhenShown). The Sheet used to be listed here, and its hidden overlay
 * could push the whole page out of place (the app scrolled off screen).
 */
export const ALWAYS_RENDERED: ReadonlySet<PanelId> = new Set<PanelId>();

export function rendererFor(id: string): DockviewPanelRenderer {
  return ALWAYS_RENDERED.has(id as PanelId) ? 'always' : 'onlyWhenVisible';
}

/** Give every panel in the layout its renderer (saved layouts may predate the policy). */
export function applyRenderPolicy(api: DockviewApi): void {
  for (const panel of api.panels) {
    const want = rendererFor(panel.id);
    if (panel.api.renderer !== want) panel.api.setRenderer(want);
  }
}

/** Bump when default layouts change incompatibly; old saved layouts are then ignored. */
export const LAYOUT_VERSION = 2;

export const layoutKey = (ws: WorkspaceId) => `overtone.layout.v${LAYOUT_VERSION}.${ws}`;

/** Minimum sizes so no panel can be squeezed into uselessness. */
const MIN_SIZE: Record<PanelId, { minimumWidth: number; minimumHeight: number }> = {
  files: { minimumWidth: 200, minimumHeight: 90 },
  history: { minimumWidth: 200, minimumHeight: 70 },
  properties: { minimumWidth: 200, minimumHeight: 90 },
  markers: { minimumWidth: 200, minimumHeight: 90 },
  playbackFx: { minimumWidth: 200, minimumHeight: 90 },
  editor: { minimumWidth: 360, minimumHeight: 150 },
  mixer: { minimumWidth: 260, minimumHeight: 150 },
  sheet: { minimumWidth: 320, minimumHeight: 150 },
  chords: { minimumWidth: 260, minimumHeight: 150 },
  practice: { minimumWidth: 320, minimumHeight: 150 },
  interpretation: { minimumWidth: 220, minimumHeight: 120 },
  levels: { minimumWidth: 160, minimumHeight: 48 },
  selection: { minimumWidth: 220, minimumHeight: 64 },
};

type Position = AddPanelPositionOptions;

function add(api: DockviewApi, id: PanelId, position?: Position, opts: { inactive?: boolean } = {}): IDockviewPanel {
  const existing = api.getPanel(id);
  if (existing) return existing;
  return api.addPanel({
    id,
    component: id,
    title: PANELS[id].title,
    ...(position ? { position } : {}),
    inactive: opts.inactive,
    renderer: rendererFor(id),
    ...MIN_SIZE[id],
  });
}

function within(api: DockviewApi, id: PanelId, ref: PanelId): IDockviewPanel {
  return add(api, id, { referencePanel: ref, direction: 'within' }, { inactive: true });
}

function size(api: DockviewApi, id: PanelId, s: { width?: number; height?: number }) {
  api.getPanel(id)?.group.api.setSize(s);
}

/** Scale a preferred pixel size down on small windows. */
function fit(px: number, total: number, maxShare: number): number {
  return Math.round(Math.min(px, total * maxShare));
}

function buildDefault(api: DockviewApi) {
  const W = api.width || 1600;
  const H = api.height || 900;
  add(api, 'editor');
  for (const id of ['mixer', 'sheet', 'chords', 'practice'] as PanelId[]) within(api, id, 'editor');
  add(api, 'interpretation', { referencePanel: 'editor', direction: 'right' });
  add(api, 'levels', { direction: 'below' });
  add(api, 'selection', { referencePanel: 'levels', direction: 'right' });
  add(api, 'files', { direction: 'left' });
  add(api, 'properties', { referencePanel: 'files', direction: 'below' });
  within(api, 'markers', 'properties');
  within(api, 'playbackFx', 'properties');
  add(api, 'history', { referencePanel: 'properties', direction: 'below' });

  size(api, 'files', { width: fit(340, W, 0.26) });
  size(api, 'interpretation', { width: fit(290, W, 0.22) });
  size(api, 'selection', { width: fit(290, W, 0.22) });
  size(api, 'levels', { height: fit(118, H, 0.18) });
  size(api, 'files', { height: fit(290, H, 0.36) });
  size(api, 'history', { height: fit(210, H, 0.26) });
  api.getPanel('properties')?.api.setActive();
  api.getPanel('editor')?.api.setActive();
}

function buildArrange(api: DockviewApi) {
  const W = api.width || 1600;
  const H = api.height || 900;
  add(api, 'sheet');
  add(api, 'chords', { referencePanel: 'sheet', direction: 'right' });
  add(api, 'interpretation', { referencePanel: 'chords', direction: 'right' });
  within(api, 'playbackFx', 'interpretation');
  add(api, 'editor', { direction: 'below' });
  within(api, 'mixer', 'editor');
  within(api, 'practice', 'editor');
  add(api, 'files', { direction: 'left' });
  add(api, 'properties', { referencePanel: 'files', direction: 'below' });
  within(api, 'markers', 'properties');
  within(api, 'history', 'properties');
  add(api, 'levels', { referencePanel: 'editor', direction: 'right' });
  within(api, 'selection', 'levels');

  size(api, 'files', { width: fit(280, W, 0.22) });
  size(api, 'interpretation', { width: fit(280, W, 0.22) });
  size(api, 'chords', { width: fit(470, W, 0.32) });
  size(api, 'editor', { height: fit(250, H, 0.32) });
  size(api, 'levels', { width: fit(280, W, 0.22) });
  size(api, 'files', { height: fit(330, H, 0.45) });
  api.getPanel('sheet')?.api.setActive();
}

function buildPractice(api: DockviewApi) {
  const W = api.width || 1600;
  const H = api.height || 900;
  add(api, 'sheet');
  within(api, 'chords', 'sheet');
  within(api, 'editor', 'sheet');
  add(api, 'practice', { referencePanel: 'sheet', direction: 'below' });
  within(api, 'mixer', 'practice');
  add(api, 'interpretation', { direction: 'right' });
  within(api, 'playbackFx', 'interpretation');
  add(api, 'levels', { referencePanel: 'interpretation', direction: 'below' });
  within(api, 'selection', 'levels');
  add(api, 'files', { direction: 'left' });
  within(api, 'history', 'files');
  add(api, 'markers', { referencePanel: 'files', direction: 'below' });
  within(api, 'properties', 'markers');

  size(api, 'files', { width: fit(260, W, 0.2) });
  size(api, 'interpretation', { width: fit(290, W, 0.22) });
  size(api, 'practice', { height: fit(Math.round(H * 0.46), H, 0.55) });
  size(api, 'levels', { height: fit(130, H, 0.2) });
  size(api, 'files', { height: fit(Math.round(H * 0.5), H, 0.6) });
  api.getPanel('sheet')?.api.setActive();
  api.getPanel('practice')?.api.setActive();
}

const BUILDERS: Record<WorkspaceId, (api: DockviewApi) => void> = {
  default: buildDefault,
  arrange: buildArrange,
  practice: buildPractice,
};

/** Replace the layout with the workspace's default (panels are recreated). */
export function buildDefaultLayout(api: DockviewApi, ws: WorkspaceId): void {
  api.clear();
  BUILDERS[ws](api);
}

/**
 * Build a workspace's default layout in an off-screen dockview of the given
 * size and return it serialized. Loading that with
 * `fromJSON(..., { reuseExistingPanels: true })` switches layouts without
 * remounting panels that stay open (the editor and sheet keep their state).
 */
export function serializeDefaultLayout(
  ws: WorkspaceId,
  width: number,
  height: number,
  theme: DockviewTheme,
): SerializedDockview | null {
  if (typeof document === 'undefined' || width <= 0 || height <= 0) return null;
  const host = document.createElement('div');
  host.style.cssText = `position:fixed;left:-30000px;top:0;width:${width}px;height:${height}px;visibility:hidden;pointer-events:none;`;
  document.body.appendChild(host);
  let api: DockviewApi | null = null;
  try {
    api = createDockview(host, {
      disableAutoResizing: true,
      theme,
      announcements: false,
      createComponent: () => ({ element: document.createElement('div'), init() {} }),
    });
    api.layout(width, height, true);
    BUILDERS[ws](api);
    return api.toJSON();
  } catch (err) {
    console.warn(`could not prepare the ${ws} layout off-screen`, err);
    return null;
  } finally {
    api?.dispose();
    host.remove();
  }
}

/**
 * Where a panel goes when it is opened but not in the layout: into the group
 * of a sibling panel when one is open, else at a sensible edge.
 */
const HOMES: Record<PanelId, { siblings: PanelId[]; fallback: Position }> = {
  editor: { siblings: ['mixer', 'sheet', 'chords', 'practice'], fallback: { direction: 'right' } },
  mixer: { siblings: ['editor', 'practice', 'sheet', 'chords'], fallback: { direction: 'right' } },
  sheet: { siblings: ['editor', 'chords', 'mixer', 'practice'], fallback: { direction: 'right' } },
  chords: { siblings: ['sheet', 'editor', 'mixer', 'practice'], fallback: { direction: 'right' } },
  practice: { siblings: ['editor', 'sheet', 'mixer', 'chords'], fallback: { direction: 'below' } },
  files: { siblings: ['history', 'properties', 'markers'], fallback: { direction: 'left' } },
  properties: { siblings: ['markers', 'playbackFx', 'files', 'history'], fallback: { direction: 'left' } },
  markers: { siblings: ['properties', 'playbackFx', 'files', 'history'], fallback: { direction: 'left' } },
  playbackFx: { siblings: ['properties', 'markers', 'interpretation'], fallback: { direction: 'left' } },
  history: { siblings: ['files', 'properties', 'markers'], fallback: { direction: 'left' } },
  interpretation: { siblings: ['playbackFx'], fallback: { direction: 'right' } },
  levels: { siblings: ['selection'], fallback: { direction: 'below' } },
  selection: { siblings: ['levels'], fallback: { direction: 'below' } },
};

/** Open a panel that is not in the layout (no-op if it is). Returns the panel. */
export function placePanel(api: DockviewApi, id: PanelId): IDockviewPanel {
  const existing = api.getPanel(id);
  if (existing) return existing;
  const home = HOMES[id];
  const sibling = home.siblings.find((s) => api.getPanel(s)?.group.api.location.type === 'grid');
  const panel = sibling
    ? add(api, id, { referencePanel: sibling, direction: 'within' })
    : api.totalPanels === 0
      ? add(api, id)
      : add(api, id, home.fallback);
  if (!sibling && api.totalPanels > 1) {
    const W = api.width || 1600;
    const H = api.height || 900;
    const dir = (home.fallback as { direction: string }).direction;
    if (dir === 'left' || dir === 'right') panel.group.api.setSize({ width: fit(300, W, 0.25) });
    else panel.group.api.setSize({ height: fit(id === 'levels' || id === 'selection' ? 120 : 300, H, 0.4) });
  }
  return panel;
}

// --------------------------------------------------------------------------- //
// Persistence
// --------------------------------------------------------------------------- //

interface SavedLayout {
  version: number;
  layout: SerializedDockview;
}

/** Every panel in a serialized layout must still exist in the registry. */
function isUsable(layout: SerializedDockview | undefined): layout is SerializedDockview {
  if (!layout || typeof layout !== 'object' || !layout.grid || !layout.panels) return false;
  const panels = Object.values(layout.panels) as { id?: string; contentComponent?: string; view?: { content?: { id?: string } } }[];
  if (panels.length === 0) return false;
  return panels.every((p) => {
    const component = p.contentComponent ?? p.view?.content?.id;
    return !!component && (PANEL_IDS as string[]).includes(component) && p.id === component;
  });
}

export function loadSavedLayout(ws: WorkspaceId): SerializedDockview | null {
  try {
    const raw = localStorage.getItem(layoutKey(ws));
    if (!raw) return null;
    const saved = JSON.parse(raw) as SavedLayout;
    if (saved?.version !== LAYOUT_VERSION || !isUsable(saved.layout)) return null;
    return saved.layout;
  } catch {
    return null;
  }
}

export function saveLayout(ws: WorkspaceId, layout: SerializedDockview): void {
  try {
    localStorage.setItem(layoutKey(ws), JSON.stringify({ version: LAYOUT_VERSION, layout } satisfies SavedLayout));
  } catch {
    /* storage unavailable or full: layouts simply won't persist */
  }
}

export function clearSavedLayout(ws: WorkspaceId | 'all'): void {
  const list: WorkspaceId[] = ws === 'all' ? ['default', 'arrange', 'practice'] : [ws];
  for (const w of list) {
    try {
      localStorage.removeItem(layoutKey(w));
    } catch {
      /* ignore */
    }
  }
}
