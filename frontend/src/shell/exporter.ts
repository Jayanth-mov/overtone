/**
 * Export downloads (MIDI, MusicXML, ChordPro) from GET /api/songs/{id}/export/{format}.
 * The file is fetched first so a backend error becomes a toast instead of a
 * downloaded error page; then it is saved through a temporary object URL.
 */
import { api } from '../api/client';
import type { Song } from '../score/types';
import { slugForFile } from './format';
import { notify } from './notify';

export type ExportFormat = 'midi' | 'musicxml' | 'chordpro';

export const EXPORT_FORMATS: Record<ExportFormat, { label: string; ext: string }> = {
  midi: { label: 'MIDI', ext: 'mid' },
  musicxml: { label: 'MusicXML', ext: 'musicxml' },
  chordpro: { label: 'ChordPro', ext: 'cho' },
};

/** File name from a Content-Disposition header (RFC 6266, incl. filename*=UTF-8''…). */
export function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[2].trim().replace(/^"|"$/g, ''));
    } catch {
      /* fall through */
    }
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
  if (plain) return (plain[2] ?? plain[1]).trim() || null;
  return null;
}

export async function exportSong(song: Song, format: ExportFormat): Promise<void> {
  const info = EXPORT_FORMATS[format];
  const res = await fetch(api.exportUrl(song.id, format));
  if (!res.ok) {
    let detail = res.statusText || `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { detail?: unknown };
      if (typeof body?.detail === 'string') detail = body.detail;
    } catch {
      /* not JSON */
    }
    throw new Error(detail);
  }
  const blob = await res.blob();
  const name = filenameFromDisposition(res.headers.get('Content-Disposition')) ?? `${slugForFile(song.title)}.${info.ext}`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  notify({ kind: 'success', title: `Exported ${info.label}`, message: name });
}
