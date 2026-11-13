/**
 * Practice commands for menus, shortcuts and the command palette.
 * Registered when this module is first imported (the Practice panel imports
 * it); the shell may import it at startup so the commands exist before the
 * panel is opened.
 */
import { registerCommands } from '../shell/commands';
import { useUi } from '../state/ui';
import { practice } from './session';
import { MODE_LABEL, PRACTICE_MODES } from './targets';

let unregister: (() => void) | null = null;

export function registerPracticeCommands(): () => void {
  if (unregister) return unregister;
  const show = () => useUi.getState().focusPanel('practice');
  const off = registerCommands([
    {
      id: 'practice.start',
      title: 'Start Practice',
      category: 'Practice',
      run: async () => {
        practice.init();
        show();
        await practice.start();
      },
      enabled: () => !practice.isRunning,
    },
    {
      id: 'practice.stop',
      title: 'Stop Practice',
      category: 'Practice',
      run: () => {
        practice.stop('user');
      },
      enabled: () => practice.isRunning,
    },
    {
      id: 'practice.toggle',
      title: 'Start/Stop Practice',
      category: 'Practice',
      shortcut: 'Shift+P',
      run: async () => {
        practice.init();
        if (!practice.isRunning) show();
        await practice.toggle();
      },
    },
    {
      id: 'practice.recalibrate',
      title: 'Recalibrate Latency',
      category: 'Practice',
      run: async () => {
        show();
        await practice.calibrate();
      },
    },
    ...PRACTICE_MODES.map((mode) => ({
      id: `practice.mode.${mode}`,
      title: `Practice Mode: ${MODE_LABEL[mode]}`,
      category: 'Practice',
      run: () => {
        practice.init();
        practice.setMode(mode);
        show();
      },
      checked: () => practice.mode === mode,
    })),
  ]);
  unregister = () => {
    off();
    unregister = null;
  };
  return unregister;
}

registerPracticeCommands();
