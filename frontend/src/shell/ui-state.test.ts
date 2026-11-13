import { beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe('useUi', () => {
  it('starts in the Default workspace with best-quality, auto-language preferences', async () => {
    const { useUi } = await import('../state/ui');
    expect(useUi.getState().workspace).toBe('default');
    expect(useUi.getState().prefs).toEqual({ quality: 'best', language: null });
  });

  it('persists the workspace and preferences, and restores them', async () => {
    const first = await import('../state/ui');
    first.useUi.getState().setWorkspace('practice');
    first.useUi.getState().setPrefs({ quality: 'fast', language: 'es' });
    vi.resetModules();
    const second = await import('../state/ui');
    expect(second.useUi.getState().workspace).toBe('practice');
    expect(second.useUi.getState().prefs).toEqual({ quality: 'fast', language: 'es' });
  });

  it('ignores corrupted or unknown persisted values', async () => {
    localStorage.setItem('overtone.ui.v1', JSON.stringify({ workspace: 'nope', prefs: { quality: 'ultra', language: 'english!' } }));
    const { useUi } = await import('../state/ui');
    expect(useUi.getState().workspace).toBe('default');
    expect(useUi.getState().prefs).toEqual({ quality: 'best', language: null });
    localStorage.setItem('overtone.ui.v1', '{not json');
    vi.resetModules();
    const again = await import('../state/ui');
    expect(again.useUi.getState().workspace).toBe('default');
  });

  it('issues unique focus and layout-reset requests', async () => {
    const { useUi } = await import('../state/ui');
    useUi.getState().focusPanel('sheet');
    const a = useUi.getState().focusRequest;
    useUi.getState().focusPanel('sheet');
    const b = useUi.getState().focusRequest;
    expect(a?.panel).toBe('sheet');
    expect(b?.nonce).not.toBe(a?.nonce);
    useUi.getState().setWorkspace('arrange');
    useUi.getState().resetLayout();
    expect(useUi.getState().layoutReset?.workspace).toBe('arrange');
    useUi.getState().resetLayout('all');
    expect(useUi.getState().layoutReset?.workspace).toBe('all');
  });

  it('a rename request brings Properties forward with a fresh, increasing nonce', async () => {
    const { useUi } = await import('../state/ui');
    expect(useUi.getState().renameRequest).toBe(0);
    useUi.getState().requestRename();
    const first = useUi.getState().renameRequest;
    expect(useUi.getState().focusRequest?.panel).toBe('properties');
    expect(Math.abs(first - Date.now())).toBeLessThan(1000);
    useUi.getState().requestRename(); // same millisecond still counts as a new request
    expect(useUi.getState().renameRequest).toBeGreaterThan(first);
  });

  it('toggles dialogs independently', async () => {
    const { useUi } = await import('../state/ui');
    useUi.getState().setDialog('about', true);
    useUi.getState().setDialog('preferences', true);
    expect(useUi.getState()).toMatchObject({ aboutOpen: true, preferencesOpen: true, shortcutsOpen: false });
    useUi.getState().setDialog('about', false);
    expect(useUi.getState().aboutOpen).toBe(false);
  });
});
