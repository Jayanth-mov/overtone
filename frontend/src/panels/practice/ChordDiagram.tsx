/**
 * Guitar chord diagram drawn as inline SVG from @tombatossals/chords-db
 * fingerings, coloured with the theme tokens.
 */
import guitarDb from '@tombatossals/chords-db/lib/guitar.json';

interface DbPosition {
  frets: number[];
  fingers: number[];
  baseFret: number;
  barres: number[];
  capo?: boolean;
  midi?: number[];
}

interface DbChord {
  key: string;
  suffix: string;
  positions: DbPosition[];
}

const DB = guitarDb as unknown as { chords: Record<string, DbChord[]> };

const KEY_ALIAS: Record<string, string> = {
  C: 'C',
  'C#': 'Csharp',
  Db: 'Csharp',
  D: 'D',
  'D#': 'Eb',
  Eb: 'Eb',
  E: 'E',
  Fb: 'E',
  'E#': 'F',
  F: 'F',
  'F#': 'Fsharp',
  Gb: 'Fsharp',
  G: 'G',
  'G#': 'Ab',
  Ab: 'Ab',
  A: 'A',
  'A#': 'Bb',
  Bb: 'Bb',
  B: 'B',
  Cb: 'B',
  'B#': 'C',
};

const DB_KEY_NAME: Record<string, string> = { Csharp: 'C#', Fsharp: 'F#' };

const SUFFIX_ALIAS: Record<string, string> = {
  '': 'major',
  maj: 'major',
  M: 'major',
  major: 'major',
  m: 'minor',
  min: 'minor',
  '-': 'minor',
  minor: 'minor',
  '7': '7',
  dom7: '7',
  maj7: 'maj7',
  M7: 'maj7',
  'Δ': 'maj7',
  'Δ7': 'maj7',
  m7: 'm7',
  min7: 'm7',
  '-7': 'm7',
  dim: 'dim',
  '°': 'dim',
  o: 'dim',
  dim7: 'dim7',
  '°7': 'dim7',
  o7: 'dim7',
  aug: 'aug',
  '+': 'aug',
  sus2: 'sus2',
  sus4: 'sus4',
  sus: 'sus4',
  '7sus4': '7sus4',
  '7sus': '7sus4',
  '6': '6',
  m6: 'm6',
  min6: 'm6',
  '69': '69',
  '6/9': '69',
  '9': '9',
  maj9: 'maj9',
  m9: 'm9',
  min9: 'm9',
  add9: 'add9',
  '2': 'add9',
  madd9: 'madd9',
  m7b5: 'm7b5',
  'ø': 'm7b5',
  'ø7': 'm7b5',
  hdim7: 'm7b5',
  hdim: 'm7b5',
  '11': '11',
  m11: 'm11',
  min11: 'm11',
  '13': '13',
  maj11: 'maj11',
  maj13: 'maj13',
  mmaj7: 'mmaj7',
  mMaj7: 'mmaj7',
  minmaj7: 'mmaj7',
  '7b9': '7b9',
  '7#9': '7#9',
  '7b5': '7b5',
  aug7: 'aug7',
  '7#5': 'aug7',
  '+7': 'aug7',
  '9#11': '9#11',
  '9b5': '9b5',
};

export interface ChordShape {
  /** Display name of the fingering, e.g. "Am7". */
  name: string;
  position: DbPosition;
}

const shapeCache = new Map<string, ChordShape | null>();

/** Find a fingering for a chord symbol ("Am", "G/B", "F#m7b5"); null for N.C. or unknown chords. */
export function findChordShape(symbol: string): ChordShape | null {
  const key = symbol.trim();
  if (shapeCache.has(key)) return shapeCache.get(key) ?? null;
  const shape = lookup(key);
  shapeCache.set(key, shape);
  return shape;
}

function lookup(symbol: string): ChordShape | null {
  const m = /^([A-G])([#b♯♭]?)([^/]*)(?:\/([A-G][#b♯♭]?))?$/.exec(symbol.replace(/\s+/g, ''));
  if (!m) return null;
  const root = m[1] + m[2].replace('♯', '#').replace('♭', 'b');
  const dbKey = KEY_ALIAS[root];
  const list = dbKey ? DB.chords[dbKey] : undefined;
  if (!list) return null;
  const quality = m[3].replace(/[()]/g, '');
  const suffix = SUFFIX_ALIAS[quality] ?? SUFFIX_ALIAS[quality.toLowerCase()] ?? (/^m(?!aj)/.test(quality) ? 'minor' : 'major');
  const bass = m[4] ? m[4].replace('♯', '#').replace('♭', 'b') : null;
  let chord: DbChord | undefined;
  if (bass) {
    const prefix = suffix === 'major' ? '' : suffix === 'minor' ? 'm' : null;
    if (prefix !== null) chord = list.find((c) => c.suffix === `${prefix}/${bass}`);
  }
  chord ??= list.find((c) => c.suffix === suffix);
  chord ??= list.find((c) => c.suffix === (suffix.startsWith('m') && !suffix.startsWith('maj') ? 'minor' : 'major'));
  const position = chord?.positions[0];
  if (!chord || !position) return null;
  return { name: symbol, position };
}

/** Display name of a chords-db key ("Csharp" → "C#"). */
export function dbKeyName(k: string): string {
  return DB_KEY_NAME[k] ?? k;
}

/**
 * A fingering as the arrangement gives it (score/interpret ChordDiagram):
 * string 1 (high e) first; frets and barres are ABSOLUTE fret numbers counted
 * from the capo (-1 muted, 0 open); `baseFret` is the first fret of the window.
 */
export interface ArrangedFingering {
  frets: number[];
  fingers: number[];
  baseFret: number;
  barres: number[];
}

/**
 * The arrangement's fingering as a diagram position: low E first, frets and
 * barres relative to the window (1 = `baseFret`), like chords-db stores them.
 */
export function arrangedPosition(f: ArrangedFingering): DbPosition {
  const base = Math.max(1, Math.round(f.baseFret) || 1);
  const rel = (x: number) => (x > 0 ? x - base + 1 : x);
  return {
    frets: [...f.frets].reverse().map(rel),
    fingers: [...f.fingers].reverse(),
    baseFret: base,
    barres: f.barres.map(rel).filter((b) => b > 0),
  };
}

export function ChordDiagram({
  symbol,
  width = 76,
  capo = 0,
  fingering = null,
}: {
  symbol: string;
  width?: number;
  capo?: number;
  /** Use this fingering (the one the Sheet shows) instead of looking the symbol up. */
  fingering?: ArrangedFingering | null;
}) {
  const shape: ChordShape | null =
    fingering && fingering.frets.length === 6
      ? // Drawn low E on the left, like chords-db.
        { name: symbol, position: arrangedPosition(fingering) }
      : findChordShape(symbol);
  const strings = 6;
  // Four fret rows, more for the rare shape that spans further.
  const frets = Math.max(4, ...(shape?.position.frets ?? []));
  const padX = 12;
  const padTop = 16;
  const gridW = width - padX * 2;
  const sx = gridW / (strings - 1);
  const fy = sx * 1.2;
  const gridH = fy * frets;
  const height = padTop + gridH + 8;
  const xs = (s: number) => padX + s * sx;
  const yf = (f: number) => padTop + f * fy;

  if (!shape) {
    return (
      <svg width={width} height={height} role="img" aria-label={`${symbol}: no diagram`}>
        <text x={width / 2} y={height / 2} textAnchor="middle" fontSize={10} style={{ fill: 'var(--ot-text-faint)' }}>
          no diagram
        </text>
      </svg>
    );
  }
  const p = shape.position;
  const dotR = Math.min(sx, fy) * 0.36;
  return (
    <svg width={width} height={height} role="img" aria-label={`${symbol} chord diagram`}>
      {/* nut or base fret */}
      {p.baseFret <= 1 ? (
        <rect x={xs(0) - 1} y={yf(0) - 3} width={gridW + 2} height={3} style={{ fill: 'var(--ot-text)' }} />
      ) : (
        <text x={xs(0) - 4} y={yf(0.5) + 3} textAnchor="end" fontSize={8} style={{ fill: 'var(--ot-text-dim)' }}>
          {p.baseFret}
        </text>
      )}
      {Array.from({ length: frets + 1 }, (_, f) => (
        <line key={`f${f}`} x1={xs(0)} x2={xs(strings - 1)} y1={yf(f)} y2={yf(f)} style={{ stroke: 'var(--ot-border-strong)' }} />
      ))}
      {Array.from({ length: strings }, (_, s) => (
        <line key={`s${s}`} x1={xs(s)} x2={xs(s)} y1={yf(0)} y2={yf(frets)} style={{ stroke: 'var(--ot-text-dim)' }} strokeWidth={s < 3 ? 1.2 : 0.8} />
      ))}
      {/* barres */}
      {p.barres.map((b) => {
        const on = p.frets.map((f, s) => (f === b ? s : -1)).filter((s) => s >= 0);
        if (on.length < 2) return null;
        const s0 = Math.min(...on);
        const s1 = Math.max(...on);
        return (
          <rect
            key={`b${b}`}
            x={xs(s0) - dotR}
            y={yf(b - 0.5) - dotR}
            width={xs(s1) - xs(s0) + dotR * 2}
            height={dotR * 2}
            rx={dotR}
            style={{ fill: 'var(--ot-text-strong)' }}
          />
        );
      })}
      {p.frets.map((f, s) => {
        if (f < 0)
          return (
            <text key={`m${s}`} x={xs(s)} y={padTop - 5} textAnchor="middle" fontSize={9} style={{ fill: 'var(--ot-text-faint)' }}>
              ×
            </text>
          );
        if (f === 0)
          return (
            <circle key={`o${s}`} cx={xs(s)} cy={padTop - 8} r={2.6} style={{ fill: 'none', stroke: 'var(--ot-text-dim)' }} />
          );
        const inBarre = p.barres.includes(f) && p.frets.filter((x) => x === f).length > 1;
        return (
          <g key={`d${s}`}>
            {!inBarre && <circle cx={xs(s)} cy={yf(f - 0.5)} r={dotR} style={{ fill: 'var(--ot-text-strong)' }} />}
            {p.fingers[s] > 0 && width >= 70 && (!inBarre || s === p.frets.findIndex((x) => x === f)) ? (
              <text x={xs(s)} y={yf(f - 0.5) + 3} textAnchor="middle" fontSize={8} style={{ fill: 'var(--ot-bg-inset)' }}>
                {p.fingers[s]}
              </text>
            ) : null}
          </g>
        );
      })}
      {capo > 0 ? (
        <text x={width - 2} y={height - 1} textAnchor="end" fontSize={8} style={{ fill: 'var(--ot-text-dim)' }}>
          capo {capo}
        </text>
      ) : null}
    </svg>
  );
}
