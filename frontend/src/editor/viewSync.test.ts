import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Song } from '../score/types';
import { useLibrary } from '../state/library';
import { useView } from '../state/view';
import { allStages, buildDemoSong, stageState } from './testing/demoSong';
import { installViewSync, knownDuration } from './viewSync';

const a = buildDemoSong({ rate: 2000, id: 'song-a' }).song;
const b: Song = { ...buildDemoSong({ rate: 2000, id: 'song-b' }).song, duration_s: 95.5 };
const importing: Song = {
  ...b,
  id: 'song-c',
  status: 'processing',
  stages: { ...allStages('pending', b.created_at), ingest: stageState('running', b.created_at, 0.3) },
};

let stop: () => void = () => {};

beforeEach(() => {
  useLibrary.setState({ songs: { [a.id]: a, [b.id]: b, [importing.id]: importing }, order: [a.id, b.id, importing.id], selectedId: null });
  useView.setState({ viewStart: 0, viewEnd: 0, selection: null, duration: 0 });
  stop = installViewSync();
});

afterEach(() => {
  stop();
  useLibrary.setState({ songs: {}, order: [], selectedId: null });
});

describe('view store follows the selected song (no Editor panel needed)', () => {
  it('takes the new song’s duration and drops the old selection and view', () => {
    useLibrary.setState({ selectedId: a.id });
    expect(useView.getState().duration).toBe(a.duration_s);
    useView.getState().setView(10, 20);
    useView.getState().setSelection({ start: 12, end: 14 });

    useLibrary.setState({ selectedId: b.id });
    const v = useView.getState();
    expect(v.selection).toBeNull();
    expect(v.duration).toBe(95.5);
    expect([v.viewStart, v.viewEnd]).toEqual([0, 95.5]);
  });

  it('waits for ingest before taking a duration, then adopts it', () => {
    useLibrary.setState({ selectedId: a.id });
    useLibrary.setState({ selectedId: importing.id });
    expect(useView.getState().duration).toBe(0);
    expect(knownDuration(importing)).toBeNull();
    const done = { ...importing, stages: { ...importing.stages, ingest: stageState('done', importing.created_at) } };
    useLibrary.setState({ songs: { ...useLibrary.getState().songs, [importing.id]: done } });
    expect(useView.getState().duration).toBe(95.5);
  });

  it('leaves the view alone on unrelated library updates', () => {
    useLibrary.setState({ selectedId: a.id });
    useView.getState().setView(30, 40);
    useView.getState().setSelection({ start: 31, end: 32 });
    useLibrary.setState({ scoreLoading: { [a.id]: true } });
    useLibrary.setState({ songs: { ...useLibrary.getState().songs, [a.id]: { ...a, title: 'Renamed' } } });
    const v = useView.getState();
    expect([v.viewStart, v.viewEnd]).toEqual([30, 40]);
    expect(v.selection).toEqual({ start: 31, end: 32 });
  });

  it('is idempotent', () => {
    expect(installViewSync()).toBe(stop);
  });

  it('takes the duration of a song already selected when it starts', () => {
    stop();
    useLibrary.setState({ selectedId: b.id });
    useView.setState({ duration: 0 });
    stop = installViewSync();
    expect(useView.getState().duration).toBe(95.5);
  });

  it('an old stop function does not stop a newer installation', () => {
    const old = stop;
    old();
    stop = installViewSync();
    old(); // called again (e.g. a second cleanup): must not drop the new subscription
    expect(installViewSync()).toBe(stop);
    useLibrary.setState({ selectedId: b.id });
    expect(useView.getState().duration).toBe(95.5);
  });
});
