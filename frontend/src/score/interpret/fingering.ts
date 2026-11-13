/**
 * Tab fingering: choose a string and fret for every note so the whole passage
 * is as easy as possible to play.
 *
 * Each event (a single note or a chord) gets candidate fingerings. The
 * fretting hand is modelled explicitly: a state is (fingering, hand position)
 * where the hand position is the fret under the index finger, covering four
 * frets. Notes inside the current window cost nothing to reach; moving the
 * hand costs per shift. A Viterbi pass picks the cheapest path, so a melody
 * stays in one position and changes strings rather than sliding up one string.
 *
 * Strings are numbered from 1 = highest; frets are counted from the capo.
 */

export interface FretChoice {
  string: number;
  fret: number;
}

export interface FingeringOptions {
  /** Open-string pitches, string 1 (highest) first. */
  tuning: number[];
  capo: number;
  /** Highest fret (above the capo) the level allows. */
  maxFret: number;
  /** Largest distance between the lowest and highest fretted note of one chord. */
  maxStretch?: number;
  /** Reward open strings (beginner-friendly). Default true. */
  preferOpen?: boolean;
  /** Favour low positions; 0 = indifferent. Default 0.05 per fret. */
  heightCost?: number;
}

export interface FingerEvent {
  /** MIDI pitches sounding together. */
  midis: number[];
  /** Ticks since the previous event started (larger gaps make shifts cheaper). */
  gap?: number;
}

export interface FingeringResult {
  /** Per event, per input pitch (same order): the chosen position, or null when no string can play it. */
  positions: (FretChoice | null)[][];
  /** Number of notes that could not be placed. */
  unplayable: number;
}

interface Candidate {
  /** Choice per pitch index (null = dropped). */
  choice: (FretChoice | null)[];
  cost: number;
  minFret: number | null;
  maxFret: number | null;
  meanString: number;
}

interface State {
  cand: number;
  hand: number;
  cost: number;
}

const MAX_CANDIDATES = 16;
/** Frets one hand position covers without stretching (index on `hand`, pinky on `hand + 3`). */
const HAND_SPAN = 3;

function positionsFor(midi: number, opts: FingeringOptions): FretChoice[] {
  const out: FretChoice[] = [];
  opts.tuning.forEach((open, i) => {
    const fret = midi - (open + opts.capo);
    if (fret >= 0 && fret <= opts.maxFret) out.push({ string: i + 1, fret });
  });
  return out;
}

function localCost(choice: FretChoice[], opts: FingeringOptions): number {
  const fretted = choice.filter((c) => c.fret > 0).map((c) => c.fret);
  const stretchLimit = opts.maxStretch ?? 4;
  let cost = 0;
  if (fretted.length > 0) {
    const span = Math.max(...fretted) - Math.min(...fretted);
    if (span > stretchLimit) return Infinity;
    if (span > 2) cost += (span - 2) * 1.2;
    const mean = fretted.reduce((a, b) => a + b, 0) / fretted.length;
    cost += mean * (opts.heightCost ?? 0.05);
  }
  if (opts.preferOpen ?? true) cost -= 0.3 * choice.filter((c) => c.fret === 0).length;
  // Chords on non-adjacent strings need muting in between.
  if (choice.length > 1) {
    const strings = choice.map((c) => c.string).sort((a, b) => a - b);
    const gaps = strings[strings.length - 1] - strings[0] + 1 - strings.length;
    cost += gaps * 0.6;
  }
  return cost;
}

/** Enumerate fingerings for one event; higher pitches must sit on higher (lower-numbered) strings. */
function candidatesFor(midis: number[], opts: FingeringOptions): Candidate[] {
  const order = midis.map((m, i) => ({ m, i })).sort((a, b) => b.m - a.m);
  const options = order.map(({ m }) => positionsFor(m, opts));
  const results: Candidate[] = [];

  const build = (dropped: Set<number>) => {
    const chosen: (FretChoice | null)[] = new Array(midis.length).fill(null);
    const walk = (k: number, lastString: number, acc: FretChoice[]) => {
      if (results.length > 400) return;
      if (k === order.length) {
        const cost = localCost(acc, opts) + dropped.size * 25;
        if (!Number.isFinite(cost)) return;
        const fretted = acc.filter((c) => c.fret > 0).map((c) => c.fret);
        results.push({
          choice: [...chosen],
          cost,
          minFret: fretted.length ? Math.min(...fretted) : null,
          maxFret: fretted.length ? Math.max(...fretted) : null,
          meanString: acc.length ? acc.reduce((a, c) => a + c.string, 0) / acc.length : 0,
        });
        return;
      }
      const idx = order[k].i;
      if (dropped.has(k)) {
        walk(k + 1, lastString, acc);
        return;
      }
      for (const opt of options[k]) {
        if (opt.string <= lastString) continue;
        chosen[idx] = opt;
        walk(k + 1, opt.string, [...acc, opt]);
        chosen[idx] = null;
      }
    };
    walk(0, 0, []);
  };

  build(new Set());
  if (results.length === 0) {
    // Drop unplayable notes first, then (for big chords) inner notes until something fits.
    const dropped = new Set<number>();
    options.forEach((o, k) => {
      if (o.length === 0) dropped.add(k);
    });
    build(dropped);
    for (let k = order.length - 2; results.length === 0 && k >= 1; k--) {
      dropped.add(k);
      build(dropped);
    }
    if (results.length === 0) {
      results.push({ choice: new Array(midis.length).fill(null), cost: 25 * midis.length, minFret: null, maxFret: null, meanString: 0 });
    }
  }
  results.sort((a, b) => a.cost - b.cost);
  return results.slice(0, MAX_CANDIDATES);
}

/** Hand positions (index-finger fret) from which a candidate can be played. */
function handPositions(c: Candidate, maxFret: number): number[] {
  if (c.minFret === null || c.maxFret === null) {
    // Open strings only: the hand can stay wherever it is.
    const out: number[] = [];
    for (let p = 1; p <= Math.max(1, maxFret - HAND_SPAN); p++) out.push(p);
    return out;
  }
  const lo = Math.max(1, c.maxFret - HAND_SPAN);
  const hi = c.minFret;
  if (lo > hi) return [hi]; // a stretch: the index finger stays on the lowest fret
  const out: number[] = [];
  for (let p = lo; p <= hi; p++) out.push(p);
  return out;
}

function moveCost(from: number, to: number, gap: number | undefined): number {
  const d = Math.abs(from - to);
  if (d === 0) return 0;
  const cost = 0.6 + 0.35 * d;
  // A rest or a long note before the event gives the hand time to move.
  return gap !== undefined && gap >= 480 ? cost * 0.5 : cost;
}

/** Choose positions for a sequence of events (Viterbi over fingering × hand position). */
export function fingerEvents(events: FingerEvent[], opts: FingeringOptions): FingeringResult {
  if (events.length === 0) return { positions: [], unplayable: 0 };
  const cands = events.map((e) => candidatesFor(e.midis, opts));
  const layers: State[][] = [];
  const back: number[][] = [];

  // First event: start anywhere, slight preference for low positions.
  const first: State[] = [];
  cands[0].forEach((c, ci) => {
    for (const hand of handPositions(c, opts.maxFret)) first.push({ cand: ci, hand, cost: c.cost + hand * 0.02 });
  });
  layers.push(first);
  back.push(first.map(() => -1));

  for (let t = 1; t < events.length; t++) {
    const prev = layers[t - 1];
    const layer: State[] = [];
    const brow: number[] = [];
    const gap = events[t].gap;
    cands[t].forEach((c, ci) => {
      for (const hand of handPositions(c, opts.maxFret)) {
        let best = Infinity;
        let arg = 0;
        for (let j = 0; j < prev.length; j++) {
          const p = prev[j];
          const pc = cands[t - 1][p.cand];
          let v = p.cost + moveCost(p.hand, hand, gap);
          if (pc.meanString > 0 && c.meanString > 0) v += Math.abs(pc.meanString - c.meanString) * 0.1;
          if (v < best) {
            best = v;
            arg = j;
          }
        }
        layer.push({ cand: ci, hand, cost: best + c.cost });
        brow.push(arg);
      }
    });
    layers.push(layer);
    back.push(brow);
  }

  const last = layers[layers.length - 1];
  let j = 0;
  for (let k = 1; k < last.length; k++) if (last[k].cost < last[j].cost) j = k;
  const positions: (FretChoice | null)[][] = new Array(events.length);
  for (let t = events.length - 1; t >= 0; t--) {
    positions[t] = cands[t][layers[t][j].cand].choice;
    j = back[t][j];
  }
  const unplayable = positions.reduce((acc, p) => acc + p.filter((x) => x === null).length, 0);
  return { positions, unplayable };
}
