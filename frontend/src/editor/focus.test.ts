import { afterEach, describe, expect, it } from 'vitest';
import { claimEditorFocus, isSliderKey } from './focus';

afterEach(() => {
  document.body.innerHTML = '';
});

function setup() {
  document.body.innerHTML = `
    <input id="filter" type="text" />
    <div id="editor" tabindex="-1">
      <canvas id="wave"></canvas>
      <button id="zoom" type="button">Zoom</button>
      <input id="vol" type="range" />
    </div>`;
  const $ = (id: string) => document.getElementById(id)!;
  return { filter: $('filter') as HTMLInputElement, editor: $('editor'), wave: $('wave'), zoom: $('zoom'), vol: $('vol') };
}

describe('claimEditorFocus', () => {
  it('takes focus from a text field elsewhere when the waveform is clicked', () => {
    const { filter, editor, wave } = setup();
    filter.focus();
    claimEditorFocus(editor, wave);
    expect(document.activeElement).toBe(editor);
  });

  it('does the same for toolbar buttons that keep focus off themselves', () => {
    const { filter, editor, zoom } = setup();
    filter.focus();
    claimEditorFocus(editor, zoom);
    expect(document.activeElement).toBe(editor);
  });

  it('lets form controls in the editor take focus themselves', () => {
    const { filter, editor, vol } = setup();
    filter.focus();
    claimEditorFocus(editor, vol);
    expect(document.activeElement).toBe(filter); // the slider's own focus follows natively
  });

  it('leaves focus that is already inside the editor', () => {
    const { editor, wave, zoom } = setup();
    zoom.focus();
    claimEditorFocus(editor, wave);
    expect(document.activeElement).toBe(zoom);
  });
});

describe('isSliderKey', () => {
  const k = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean }> = {}) => ({
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    ...mods,
  });
  it('claims the keys a focused slider moves with, not shortcuts', () => {
    expect(isSliderKey(k('ArrowLeft'))).toBe(true);
    expect(isSliderKey(k('End'))).toBe(true);
    expect(isSliderKey(k(' '))).toBe(false); // Space still plays/pauses
    expect(isSliderKey(k('l'))).toBe(false);
    expect(isSliderKey(k('ArrowUp', { altKey: true }))).toBe(false); // ⌥↑ transposes
  });
});
