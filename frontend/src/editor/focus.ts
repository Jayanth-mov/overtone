/**
 * Keyboard focus for the Editor.
 *
 * The editor's pointer handlers cancel the default pointerdown action (no text
 * selection, no native drag), which also stops the browser from moving focus.
 * Without help, a text field elsewhere (the Files filter, a Selection/View
 * value) would keep the focus after a click on the waveform, and the next "="
 * or Space would be typed into it instead of zooming or playing. So a
 * pointerdown anywhere in the editor moves focus to the editor itself (a
 * focusable root with tabIndex -1), unless it lands on a form control that
 * takes focus on its own.
 */

/** Elements that receive focus themselves when clicked. */
const FOCUSABLE_CONTROL = 'input, select, textarea, [contenteditable=""], [contenteditable="true"]';

/** Call from the editor root's pointerdown (capture phase). */
export function claimEditorFocus(root: HTMLElement, target: EventTarget | null) {
  if (target instanceof Element && target.closest(FOCUSABLE_CONTROL)) return;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  // Focus already inside the editor (a button reached with Tab, the root itself): leave it.
  if (active && active !== document.body && root.contains(active)) return;
  root.focus({ preventScroll: true });
}

/**
 * Keys a focused slider uses itself; stopping them at the slider keeps the
 * app's global shortcuts (←/→ nudge, Home/End) from also firing.
 */
const SLIDER_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

export function isSliderKey(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }): boolean {
  return SLIDER_KEYS.has(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey;
}
