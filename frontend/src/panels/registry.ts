/**
 * Every dockable panel. The shell builds the layout from this table.
 * Each panel lives in its own folder and default-exports a component that
 * fills its container (100% width/height) and needs no props.
 *
 * `load` is the panel's dynamic import; `component` is the lazy component made
 * from it. The shell wraps each panel in Suspense and an error boundary and
 * re-imports through `load` when the user retries a panel that failed.
 *
 * Owners (who may edit the panel's folder):
 *   shell     files, history, properties, markers, selection
 *   audio     playbackFx, mixer, levels
 *   editor    editor
 *   sheet     sheet, chords, interpretation
 *   practice  practice
 */
import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

export type PanelId =
  | 'files'
  | 'history'
  | 'properties'
  | 'markers'
  | 'playbackFx'
  | 'editor'
  | 'mixer'
  | 'sheet'
  | 'chords'
  | 'practice'
  | 'interpretation'
  | 'levels'
  | 'selection';

type PanelModule = { default: ComponentType };

export interface PanelDef {
  id: PanelId;
  title: string;
  owner: 'shell' | 'audio' | 'editor' | 'sheet' | 'practice';
  load: () => Promise<PanelModule>;
  component: LazyExoticComponent<ComponentType>;
}

function panel(id: PanelId, title: string, owner: PanelDef['owner'], load: () => Promise<PanelModule>): PanelDef {
  return { id, title, owner, load, component: lazy(load) };
}

export const PANELS: Record<PanelId, PanelDef> = {
  files: panel('files', 'Files', 'shell', () => import('./files/FilesPanel')),
  history: panel('history', 'History', 'shell', () => import('./history/HistoryPanel')),
  properties: panel('properties', 'Properties', 'shell', () => import('./properties/PropertiesPanel')),
  markers: panel('markers', 'Markers', 'shell', () => import('./markers/MarkersPanel')),
  selection: panel('selection', 'Selection/View', 'shell', () => import('./selection/SelectionPanel')),
  playbackFx: panel('playbackFx', 'Playback', 'audio', () => import('./playbackFx/PlaybackFxPanel')),
  mixer: panel('mixer', 'Mixer', 'audio', () => import('./mixer/MixerPanel')),
  levels: panel('levels', 'Levels', 'audio', () => import('./levels/LevelsPanel')),
  editor: panel('editor', 'Editor', 'editor', () => import('./editor/EditorPanel')),
  sheet: panel('sheet', 'Sheet', 'sheet', () => import('./sheet/SheetPanel')),
  chords: panel('chords', 'Chords & Lyrics', 'sheet', () => import('./chords/ChordsPanel')),
  interpretation: panel('interpretation', 'Interpretation', 'sheet', () => import('./interpretation/InterpretationPanel')),
  practice: panel('practice', 'Practice', 'practice', () => import('./practice/PracticePanel')),
};

export const PANEL_IDS = Object.keys(PANELS) as PanelId[];
