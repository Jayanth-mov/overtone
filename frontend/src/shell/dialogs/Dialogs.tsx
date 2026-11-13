/** Mounts whichever dialogs are open (state in useUi, confirm requests in useConfirm). */
import { useUi } from '../../state/ui';
import { AboutDialog } from './AboutDialog';
import { ConfirmDialog } from './Dialog';
import { PreferencesDialog } from './PreferencesDialog';
import { ShortcutsDialog } from './ShortcutsDialog';

export function Dialogs() {
  const about = useUi((s) => s.aboutOpen);
  const shortcuts = useUi((s) => s.shortcutsOpen);
  const preferences = useUi((s) => s.preferencesOpen);
  return (
    <>
      {preferences && <PreferencesDialog />}
      {shortcuts && <ShortcutsDialog />}
      {about && <AboutDialog />}
      <ConfirmDialog />
    </>
  );
}
