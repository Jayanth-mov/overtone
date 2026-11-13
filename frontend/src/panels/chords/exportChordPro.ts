/**
 * ChordPro "as shown": the chord chart exactly as the Chords & Lyrics panel
 * shows it (the current Interpretation settings: transposed, capo shapes on
 * guitar, simplified chords), built in the browser. Used by the panel's button
 * and by File ▸ Export ▸ ChordPro As Shown (works while the panel is closed).
 * The backend's ChordPro export is the song's own key, straight from the score.
 */
import { keyShortName, type Arrangement } from '../../score/interpret';
import { getArrangement, settingsFromState } from '../../score/interpret/useArrangement';
import { buildTimeMap } from '../../score/timemap';
import type { Score, Song } from '../../score/types';
import { useInterpretation } from '../../state/interpretation';
import { selectSelectedScore, selectSelectedSong, useLibrary } from '../../state/library';
import { buildChart, toChordPro, type Chart } from './chart';

/** A file name made from a song title (no path separators or reserved characters). */
export function safeFileName(s: string): string {
  return s.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'song';
}

/** Save text as a download. */
export function downloadText(name: string, text: string): void {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The ChordPro file of a chart as shown. */
export function chordProFile(song: Pick<Song, 'title' | 'artist'>, chart: Chart, arrangement: Arrangement): { name: string; text: string } {
  const text = toChordPro(chart, {
    title: song.title,
    artist: song.artist,
    key: keyShortName(arrangement.key),
    capo: arrangement.settings.instrument === 'guitar' ? arrangement.settings.capo : null,
    tempo: arrangement.tempoBpm ?? null,
  });
  return { name: `${safeFileName(song.title)}.cho`, text };
}

/** The selected song's chart as shown now, or why there is none. */
export function chordProAsShown(
  song: Song | null = selectSelectedSong(useLibrary.getState()),
  score: Score | null = selectSelectedScore(useLibrary.getState()),
): { name: string; text: string } {
  if (!song) throw new Error('No song is open.');
  if (!score) throw new Error(`The score for “${song.title}” is not built yet.`);
  const { arrangement, error } = getArrangement(score, settingsFromState(useInterpretation.getState()));
  if (!arrangement) throw new Error(error ?? 'The chord chart could not be built.');
  return chordProFile(song, buildChart(score, arrangement, buildTimeMap(score)), arrangement);
}

/** Download the selected song's ChordPro as shown. Throws when there is nothing to export. */
export function exportChordProAsShown(): void {
  const file = chordProAsShown();
  downloadText(file.name, file.text);
}
