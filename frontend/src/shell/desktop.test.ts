import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./importer', () => ({ importFiles: vi.fn() }));

import { importFiles } from './importer';
import { engineStartHint } from './engineHint';
import { installDesktopBridge, isDesktopApp, type DesktopFile } from './desktop';

afterEach(() => {
  delete window.overtoneDesktop;
  vi.mocked(importFiles).mockClear();
});

describe('desktop bridge', () => {
  it('does nothing in a plain browser', () => {
    expect(isDesktopApp()).toBe(false);
    const remove = installDesktopBridge();
    expect(typeof remove).toBe('function');
    remove();
    expect(engineStartHint()).toContain('./run.sh');
  });

  it('imports files opened from Finder or dropped on the Dock icon', () => {
    let deliver: ((files: DesktopFile[]) => void) | null = null;
    const unsubscribe = vi.fn();
    window.overtoneDesktop = {
      platform: 'darwin',
      onOpenFiles: (cb) => {
        deliver = cb;
        return unsubscribe;
      },
      onStatus: () => () => {},
    };
    expect(isDesktopApp()).toBe(true);
    expect(engineStartHint()).toContain('Restart Engine');

    const remove = installDesktopBridge();
    deliver!([{ name: 'song.mp3', data: new Uint8Array([1, 2, 3]) }]);
    expect(importFiles).toHaveBeenCalledTimes(1);
    const [files] = vi.mocked(importFiles).mock.calls[0];
    expect(files.map((f) => [f.name, f.size])).toEqual([['song.mp3', 3]]);

    remove();
    expect(unsubscribe).toHaveBeenCalled();
  });
});
