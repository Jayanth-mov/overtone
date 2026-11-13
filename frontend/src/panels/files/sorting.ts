/** Sorting and filtering for the Files panel table. */
import type { Song } from '../../score/types';

export type SortKey = 'name' | 'status' | 'duration' | 'rate' | 'channels' | 'size' | 'created';

export interface SortState {
  key: SortKey;
  dir: 1 | -1;
}

const STATUS_RANK: Record<Song['status'], number> = { processing: 0, queued: 1, error: 2, ready: 3 };

export function sortSongs(songs: Song[], sort: SortState): Song[] {
  const val = (s: Song): string | number => {
    switch (sort.key) {
      case 'name':
        return s.title.toLowerCase();
      case 'status':
        return STATUS_RANK[s.status] ?? 9;
      case 'duration':
        return s.duration_s;
      case 'rate':
        return s.sample_rate;
      case 'channels':
        return s.channels;
      case 'size':
        return s.size_bytes;
      default:
        return s.created_at;
    }
  };
  return [...songs].sort((a, b) => {
    const va = val(a);
    const vb = val(b);
    if (va < vb) return -sort.dir;
    if (va > vb) return sort.dir;
    return a.title.localeCompare(b.title);
  });
}

/** Case-insensitive match on title, artist or file name. */
export function filterSongs(songs: Song[], query: string): Song[] {
  const q = query.trim().toLowerCase();
  if (!q) return songs;
  return songs.filter((s) => [s.title, s.artist ?? '', s.filename].some((field) => field.toLowerCase().includes(q)));
}
