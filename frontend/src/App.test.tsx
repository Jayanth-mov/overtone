/** App startup: services the whole app relies on are running before any panel opens. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { buildDemoSong } from './editor/testing/demoSong';
import { installViewSync } from './editor/viewSync';
import { useLibrary } from './state/library';
import { useView } from './state/view';
import App from './App';

// The workspace and the system poller are not under test here.
vi.mock('./shell/Shell', () => ({ Shell: () => null }));
vi.mock('./shell/system', () => ({ startSystemPolling: () => () => {} }));

const song = { ...buildDemoSong({ rate: 2000, id: 'song-x' }).song, duration_s: 81.25 };

afterEach(() => {
  useLibrary.setState({ songs: {}, order: [], selectedId: null });
});

describe('App startup', () => {
  it('keeps the view store on the selected song although the Editor panel never opened', () => {
    useLibrary.setState({ init: async () => {}, songs: { [song.id]: song }, order: [song.id], selectedId: null });
    useView.setState({ viewStart: 0, viewEnd: 0, selection: null, duration: 0 });
    const app = render(<App />);
    useLibrary.setState({ selectedId: song.id });
    expect(useView.getState().duration).toBe(81.25);
    expect(useView.getState().viewEnd).toBe(81.25);
    // Installing it again (the editor's commands do) does not add a second follower.
    const stop = installViewSync();
    expect(installViewSync()).toBe(stop);
    app.unmount();
    // Stopped with the app.
    useLibrary.setState({ selectedId: null });
    useView.setState({ duration: 5 });
    useLibrary.setState({ selectedId: song.id });
    expect(useView.getState().duration).toBe(5);
  });
});
