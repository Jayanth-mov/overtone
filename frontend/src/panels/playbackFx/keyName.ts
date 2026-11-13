/** Key spelling for the transpose readout ("C major → D major"). */
import { Interval, Key, Note } from 'tonal';

export type Mode = 'major' | 'minor';

function alteration(tonic: string, mode: Mode): number {
  const k = mode === 'major' ? Key.majorKey(tonic) : Key.minorKey(tonic);
  return typeof k.alteration === 'number' ? k.alteration : NaN;
}

/**
 * The key `semitones` above (or below) `tonic` `mode`, spelled with the fewest
 * accidentals (Db major rather than C# major; ties keep the original key's
 * sharp/flat direction).
 */
export function transposeKey(tonic: string, mode: Mode, semitones: number): { tonic: string; mode: Mode } {
  const pc = Note.pitchClass(tonic);
  if (!pc) return { tonic, mode };
  const s = ((Math.round(semitones) % 12) + 12) % 12;
  if (s === 0) return { tonic: pc, mode };
  const moved = Note.pitchClass(Note.transpose(`${pc}4`, Interval.fromSemitones(s)));
  const candidates = Array.from(new Set([moved, Note.enharmonic(moved), Note.simplify(moved)].filter(Boolean)));
  const dir = Math.sign(alteration(pc, mode)) || 1;
  let best = moved;
  let bestScore = Infinity;
  for (const c of candidates) {
    const a = alteration(c, mode);
    if (!Number.isFinite(a)) continue;
    // Fewest accidentals; on a tie prefer the original direction (sharps vs flats).
    const score = Math.abs(a) * 2 + (Math.sign(a) === -dir ? 1 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return { tonic: best, mode };
}

export function keyLabel(tonic: string, mode: Mode): string {
  return `${tonic.replace('#', '♯').replace(/b$/, '♭')} ${mode}`;
}

/** m:ss.mmm (or h:mm:ss.mmm). */
export function formatTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const ms = Math.round(s * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const sec = Math.floor((ms % 60000) / 1000);
  const frac = String(ms % 1000).padStart(3, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}.${frac}` : `${m}:${ss}.${frac}`;
}
