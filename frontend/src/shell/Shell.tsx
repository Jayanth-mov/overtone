/**
 * The workspace: menu bar, toolbar, offline banner, docked panels and the
 * status bar, plus the overlays (toasts, upload tray, drop zone, dialogs,
 * context menus).
 */
import { DockWorkspace } from './dock/DockWorkspace';
import { Dialogs } from './dialogs/Dialogs';
import { OfflineBanner, Toasts, UploadTray } from './Feedback';
import { ImportDropZone } from './ImportDropZone';
import { MenuBar } from './MenuBar';
import { MenuLayer } from './menus/MenuLayer';
import { StatusBar } from './StatusBar';
import { Toolbar } from './Toolbar';

export function Shell() {
  return (
    <div className="ot-app">
      <MenuBar />
      <Toolbar />
      <div className="ot-banner-slot">
        <OfflineBanner />
      </div>
      <main className="ot-workspace" aria-label="Workspace">
        <DockWorkspace />
      </main>
      <StatusBar />
      <UploadTray />
      <Toasts />
      <ImportDropZone />
      <Dialogs />
      <MenuLayer />
    </div>
  );
}
