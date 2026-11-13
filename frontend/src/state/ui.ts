/**
 * App-chrome state: workspace, which panel to bring forward, dialogs, the
 * command palette and user preferences.
 * Owner: shell module. Other modules may call its actions (e.g. focusPanel).
 *
 * The workspace and preferences persist in localStorage (a per-browser
 * convenience; nothing here is needed for correctness).
 */
import { create } from 'zustand';
import type { PanelId } from '../panels/registry';
import type { Quality } from '../score/types';

export type WorkspaceId = 'default' | 'arrange' | 'practice';

export const WORKSPACES: ReadonlyArray<{ id: WorkspaceId; label: string; description: string }> = [
  { id: 'default', label: 'Default', description: 'Library, waveform editor and analysis' },
  { id: 'arrange', label: 'Arrange', description: 'Sheet music and the chord chart, side by side' },
  { id: 'practice', label: 'Practice', description: 'Practice lane under the sheet music' },
];

export interface Preferences {
  /** Stem-separation quality used for new imports. */
  quality: Quality;
  /** Lyrics language for new imports (ISO 639-1); null = auto-detect. */
  language: string | null;
}

export const DEFAULT_PREFERENCES: Preferences = { quality: 'best', language: null };

export type DialogId = 'about' | 'shortcuts' | 'preferences';

export interface UiState {
  workspace: WorkspaceId;
  /** Panel the user (or a command) asked to bring to front; the dock reacts to it. */
  focusRequest: { panel: PanelId; nonce: number } | null;
  aboutOpen: boolean;
  shortcutsOpen: boolean;
  preferencesOpen: boolean;
  paletteOpen: boolean;
  /** Ask the dock to rebuild default layouts ('all' = every workspace). */
  layoutReset: { workspace: WorkspaceId | 'all'; nonce: number } | null;
  /**
   * Time (Date.now()) of the last "Rename Song…" request, 0 = none. The Properties
   * panel focuses its title field for a recent request, also when the request
   * had to open the panel first.
   */
  renameRequest: number;
  prefs: Preferences;

  setWorkspace(ws: WorkspaceId): void;
  focusPanel(panel: PanelId): void;
  /** Bring Properties forward and put the cursor in the song's title field. */
  requestRename(): void;
  setDialog(dialog: DialogId, open: boolean): void;
  setPaletteOpen(open: boolean): void;
  /** Restore the default layout of the current workspace (or of all of them). */
  resetLayout(scope?: 'current' | 'all'): void;
  setPrefs(patch: Partial<Preferences>): void;
}

const STORAGE_KEY = 'overtone.ui.v1';
let nonce = 0;

interface Persisted {
  workspace?: WorkspaceId;
  prefs?: Partial<Preferences>;
}

function loadPersisted(): Persisted {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw) as Persisted;
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function sanitizePrefs(p: Partial<Preferences> | undefined): Preferences {
  const quality: Quality = p?.quality === 'fast' || p?.quality === 'best' ? p.quality : DEFAULT_PREFERENCES.quality;
  const language =
    typeof p?.language === 'string' && /^[a-z]{2,3}$/.test(p.language) ? p.language : DEFAULT_PREFERENCES.language;
  return { quality, language };
}

const saved = loadPersisted();
const initialWorkspace: WorkspaceId = WORKSPACES.some((w) => w.id === saved.workspace)
  ? (saved.workspace as WorkspaceId)
  : 'default';

function persist(state: Pick<UiState, 'workspace' | 'prefs'>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ workspace: state.workspace, prefs: state.prefs }));
  } catch {
    /* storage unavailable (private window, quota): keep working in memory */
  }
}

export const useUi = create<UiState>((set, get) => ({
  workspace: initialWorkspace,
  focusRequest: null,
  aboutOpen: false,
  shortcutsOpen: false,
  preferencesOpen: false,
  paletteOpen: false,
  layoutReset: null,
  renameRequest: 0,
  prefs: sanitizePrefs(saved.prefs),

  setWorkspace(workspace) {
    if (get().workspace === workspace) return;
    set({ workspace });
    persist(get());
  },
  focusPanel: (panel) => set({ focusRequest: { panel, nonce: ++nonce } }),
  requestRename() {
    get().focusPanel('properties');
    // Strictly increasing, so two requests in the same millisecond both count.
    set({ renameRequest: Math.max(Date.now(), get().renameRequest + 1) });
  },
  setDialog: (dialog, open) =>
    set(
      dialog === 'about'
        ? { aboutOpen: open }
        : dialog === 'shortcuts'
          ? { shortcutsOpen: open }
          : { preferencesOpen: open },
    ),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  resetLayout(scope = 'current') {
    set({ layoutReset: { workspace: scope === 'all' ? 'all' : get().workspace, nonce: ++nonce } });
  },
  setPrefs(patch) {
    set({ prefs: sanitizePrefs({ ...get().prefs, ...patch }) });
    persist(get());
  },
}));
