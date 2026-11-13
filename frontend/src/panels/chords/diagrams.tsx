/**
 * Chord diagrams for the chord strip: guitar shapes drawn with svguitar
 * (capo-relative, from chords-db) and a small piano keyboard with the chord
 * tones lit. Colours come from the design tokens.
 */
import { useEffect, useRef } from 'react';
import { SVGuitarChord, type Barre, type Finger } from 'svguitar';
import type { ChordDiagram } from '../../score/interpret';
import { closestVoicing, prettyChord } from '../../score/interpret';

/**
 * A design token's value for svguitar (which needs literal colours). Without
 * the token the diagram falls back to `currentColor`, which the strip's CSS
 * sets from a token too.
 */
function cssVar(name: string): string {
  if (typeof document === 'undefined') return 'currentColor';
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || 'currentColor';
}

/** svguitar chord data for a diagram (strings numbered 1 = high e, frets relative to the window). */
export function svguitarChord(d: ChordDiagram): { fingers: Finger[]; barres: Barre[]; position: number; frets: number } {
  const base = Math.max(1, d.baseFret);
  const fingers: Finger[] = [];
  const barres: Barre[] = [];
  const covered = new Map<number, [number, number]>();
  for (const bf of d.barres) {
    const strings = d.frets.map((f, i) => (f === bf ? i + 1 : 0)).filter(Boolean);
    if (strings.length < 2) continue;
    const from = Math.max(...strings);
    const to = Math.min(...strings);
    covered.set(bf, [to, from]);
    barres.push({ fromString: from, toString: to, fret: bf - base + 1 });
  }
  d.frets.forEach((f, i) => {
    const s = i + 1;
    if (f < 0) fingers.push([s, 'x']);
    else if (f === 0) fingers.push([s, 0]);
    else {
      const range = covered.get(f);
      if (range && s >= range[0] && s <= range[1]) return;
      fingers.push([s, f - base + 1]);
    }
  });
  const top = Math.max(0, ...d.frets);
  return { fingers, barres, position: base, frets: Math.max(4, top - base + 1) };
}

export function GuitarDiagram({ name, diagram }: { name: string; diagram: ChordDiagram }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.innerHTML = '';
    const data = svguitarChord(diagram);
    const text = cssVar('--ot-text');
    const strong = cssVar('--ot-text-strong');
    const dim = cssVar('--ot-text-dim');
    const bg = cssVar('--ot-bg-panel');
    try {
      new SVGuitarChord(el)
        .configure({
          strings: 6,
          frets: data.frets,
          position: data.position,
          noPosition: data.position === 1,
          tuning: [],
          title: prettyChord(name),
          titleFontSize: 52,
          titleBottomMargin: 6,
          titleColor: strong,
          color: text,
          stringColor: dim,
          fretColor: dim,
          fretLabelColor: dim,
          fretLabelFontSize: 34,
          fingerColor: strong,
          fingerTextColor: bg,
          fingerSize: 0.7,
          barreChordRadius: 0.5,
          emptyStringIndicatorSize: 0.6,
          strokeWidth: 2,
          nutWidth: 8,
          backgroundColor: 'none',
          fontFamily: 'Helvetica Neue, Helvetica, Arial, sans-serif',
          svgTitle: `${name} chord diagram`,
        })
        .chord({ fingers: data.fingers, barres: data.barres, position: data.position })
        .draw();
    } catch (err) {
      console.error('chord diagram failed', err);
      el.textContent = prettyChord(name);
    }
  }, [name, diagram]);
  return <div className="ot-chart-gdiag" ref={ref} data-testid="guitar-diagram" />;
}

const WHITE_PCS = [0, 2, 4, 5, 7, 9, 11];
const BLACK_PCS = [1, 3, 6, 8, 10];

/** Two-octave keyboard with the chord's notes (close position around middle C) lit; the root is brighter. */
export function PianoDiagram({ name, pcs }: { name: string; pcs: number[] }) {
  const notes = pcs.length ? closestVoicing(pcs, null, 55, 84, 66) : [];
  const rootMidi = notes.find((m) => m % 12 === pcs[0]);
  const low = notes.length ? Math.floor(Math.min(...notes) / 12) * 12 : 60;
  const octaves = notes.length && Math.max(...notes) >= low + 24 ? 3 : 2;
  const whiteW = 9;
  const whiteH = 34;
  const blackW = 6;
  const blackH = 21;
  const whites: { midi: number; x: number }[] = [];
  const blacks: { midi: number; x: number }[] = [];
  for (let o = 0; o < octaves; o++) {
    WHITE_PCS.forEach((pc) => whites.push({ midi: low + o * 12 + pc, x: whites.length * whiteW }));
  }
  for (const w of whites) {
    if (BLACK_PCS.includes((w.midi + 1) % 12) && w.midi + 1 < low + octaves * 12) blacks.push({ midi: w.midi + 1, x: w.x + whiteW - blackW / 2 });
  }
  const lit = new Set(notes);
  const width = whites.length * whiteW;
  return (
    <figure className="ot-chart-pdiag" data-testid="piano-diagram">
      <figcaption>{prettyChord(name)}</figcaption>
      <svg viewBox={`0 0 ${width + 1} ${whiteH + 1}`} width={width + 1} height={whiteH + 1} role="img" aria-label={`${name}: ${notes.length} notes`}>
        {whites.map((w) => (
          <rect
            key={w.midi}
            x={w.x + 0.5}
            y={0.5}
            width={whiteW}
            height={whiteH}
            rx={1.5}
            className={lit.has(w.midi) ? (w.midi === rootMidi ? 'key-white is-root' : 'key-white is-on') : 'key-white'}
          />
        ))}
        {blacks.map((b) => (
          <rect
            key={b.midi}
            x={b.x + 0.5}
            y={0.5}
            width={blackW}
            height={blackH}
            rx={1}
            className={lit.has(b.midi) ? (b.midi === rootMidi ? 'key-black is-root' : 'key-black is-on') : 'key-black'}
          />
        ))}
      </svg>
    </figure>
  );
}
