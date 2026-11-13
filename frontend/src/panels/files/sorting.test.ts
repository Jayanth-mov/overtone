import { describe, expect, it } from 'vitest';
import { makeSong } from '../../shell/testing/fixtures';
import { filterSongs, sortSongs } from './sorting';

const songs = [
  makeSong({ id: '1', title: 'beta', created_at: '2026-01-02T00:00:00Z', duration_s: 30, size_bytes: 5, status: 'ready' }),
  makeSong({ id: '2', title: 'Alpha', artist: 'Zed', created_at: '2026-01-03T00:00:00Z', duration_s: 10, size_bytes: 9, status: 'processing' }),
  makeSong({ id: '3', title: 'gamma', filename: 'take_three.wav', created_at: '2026-01-01T00:00:00Z', duration_s: 20, size_bytes: 1, status: 'error' }),
];
const ids = (list: { id: string }[]) => list.map((s) => s.id);

describe('Files sorting and filtering', () => {
  it('sorts by every column in both directions', () => {
    expect(ids(sortSongs(songs, { key: 'created', dir: -1 }))).toEqual(['2', '1', '3']);
    expect(ids(sortSongs(songs, { key: 'name', dir: 1 }))).toEqual(['2', '1', '3']); // case-insensitive
    expect(ids(sortSongs(songs, { key: 'duration', dir: 1 }))).toEqual(['2', '3', '1']);
    expect(ids(sortSongs(songs, { key: 'size', dir: -1 }))).toEqual(['2', '1', '3']);
    expect(ids(sortSongs(songs, { key: 'status', dir: 1 }))).toEqual(['2', '3', '1']); // processing, error, ready
  });

  it('does not mutate its input', () => {
    const copy = [...songs];
    sortSongs(songs, { key: 'name', dir: -1 });
    expect(songs).toEqual(copy);
  });

  it('filters by title, artist or file name', () => {
    expect(ids(filterSongs(songs, 'ALP'))).toEqual(['2']);
    expect(ids(filterSongs(songs, 'zed'))).toEqual(['2']);
    expect(ids(filterSongs(songs, 'three'))).toEqual(['3']);
    expect(ids(filterSongs(songs, '  '))).toEqual(['1', '2', '3']);
  });
});
