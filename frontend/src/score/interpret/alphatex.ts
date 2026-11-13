/**
 * Arrangement → alphaTex (alphaTab 1.9 syntax).
 *
 * One alphaTab master bar per score bar (pickups become anacrusis bars), so a
 * bar index in the rendered sheet is the bar index in the score; the Sheet
 * panel relies on that for its cursor. Every staff's bars are produced by the
 * bar writer and add up to their meter exactly.
 */
import type { NotationStyle } from '../../state/interpretation';
import { writeBars, type WrittenBeat } from './barwriter';
import { NO_CHORD, isNoChord } from './chords';
import { describeArrangement } from './arrange';
import { alphaTexKeySignature, keyContext, keyName, spellMidi, type KeyContext } from './music';
import type { ArrNote, ArrTrack, Arrangement, Clef } from './types';

export interface AlphaTexOptions {
  /** Write lyrics under the melody line (default true). */
  showLyrics?: boolean;
  /** Write chord symbols above the top staff (default true). */
  showChords?: boolean;
  /** Override every fretted track's notation (standard / tab / both). */
  notation?: NotationStyle;
  /** Guitar: chord diagrams at the top of the sheet (default true). */
  chordDiagrams?: boolean;
  /** Header lines; null hides a line. Defaults: the song title and "Instrument · Level · Key". */
  title?: string | null;
  subtitle?: string | null;
  artist?: string | null;
}

const PROGRAMS: Record<ArrTrack['instrument'], string> = {
  voice: 'choiraahs',
  piano: 'acousticgrandpiano',
  guitar: 'acousticguitarsteel',
  bass: 'electricbassfinger',
};
const SHORT_NAMES: Record<string, string> = { Voice: 'Vox', Piano: 'Pno', Guitar: 'Gtr', Chords: 'Ch.', Melody: 'Mel.', Bass: 'Bs' };

/** alphaTex strings cannot escape a double quote, so text is made safe instead. */
export function texString(text: string): string {
  const safe = text.replace(/[\r\n\t]+/g, ' ').replace(/\\/g, '/').replace(/"/g, '”');
  return `"${safe}"`;
}

function tuningNames(tuning: number[]): string {
  const sharps = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  return tuning.map((m) => `${sharps[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`).join(' ');
}

function clefTex(clef: Clef): string {
  if (clef === 'bass') return '\\clef f4';
  if (clef === 'treble8vb') return '\\clef g2 \\ottava 8vb';
  return '\\clef g2';
}

interface StaffPlan {
  notes: ArrNote[];
  flags: string;
  clef: Clef;
  pitched: boolean;
  fretted: boolean;
  carriesChords: boolean;
  carriesLyrics: boolean;
}

function staffFlags(track: ArrTrack, style: ArrTrack['staff']): string {
  if (!track.tuning) return 'score';
  if (track.display === 'slash') return style === 'tab' ? 'tabs' : style === 'both' ? 'slash tabs' : 'slash';
  return style === 'tab' ? 'tabs' : style === 'both' ? 'score tabs' : 'score';
}

function planStaves(track: ArrTrack, opts: AlphaTexOptions, isChordStaff: boolean): StaffPlan[] {
  const style = track.tuning && opts.notation ? opts.notation : track.staff;
  const lyrics = (opts.showLyrics ?? true) && track.role === 'melody';
  if (track.instrument === 'piano') {
    return [
      {
        notes: track.notes.filter((n) => n.hand !== 'L'),
        flags: 'score',
        clef: 'treble',
        pitched: true,
        fretted: false,
        carriesChords: isChordStaff,
        carriesLyrics: lyrics,
      },
      {
        notes: track.notes.filter((n) => n.hand === 'L'),
        flags: 'score',
        clef: 'bass',
        pitched: true,
        fretted: false,
        carriesChords: false,
        carriesLyrics: false,
      },
    ];
  }
  const fretted = !!track.tuning;
  return [
    {
      notes: fretted ? track.notes.filter((n) => n.string !== undefined && n.fret !== undefined) : track.notes,
      flags: staffFlags(track, style),
      clef: track.clef,
      pitched: !fretted,
      fretted,
      carriesChords: isChordStaff,
      carriesLyrics: lyrics,
    },
  ];
}

function noteToken(n: ArrNote, tie: boolean, plan: StaffPlan, ctx: KeyContext): string {
  const base = plan.fretted ? `${n.fret}.${n.string}` : spellMidi(n.midi, ctx).name;
  return tie ? `${base}{t}` : base;
}

function beatToken(
  beat: WrittenBeat<ArrNote>,
  plan: StaffPlan,
  ctx: KeyContext,
  chordAt: Map<number, string>,
): string {
  let head: string;
  if (beat.rest) head = 'r';
  else {
    // One note per string on fretted staves; pitched staves already have unique pitches.
    const seen = new Set<string>();
    const notes = beat.notes.filter((wn) => {
      const k = plan.fretted ? `s${wn.note.string}` : `m${wn.note.midi}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const tokens = notes.map((wn) => noteToken(wn.note, wn.tie, plan, ctx));
    head = tokens.length === 1 ? tokens[0] : `(${tokens.join(' ')})`;
  }
  const props: string[] = [];
  if (beat.dots) props.push('d');
  if (beat.tuplet) props.push(`tu ${beat.tuplet}`);
  const chord = plan.carriesChords ? chordAt.get(beat.tick) : undefined;
  if (chord) props.push(`ch ${texString(chord)}`);
  if (plan.carriesLyrics && beat.attack) {
    const lyric = beat.notes.map((wn) => wn.note.lyric).find((l) => l && l !== '_');
    if (lyric) props.push(`lyrics ${texString(lyric)}`);
  }
  return `${head}.${beat.value}${props.length ? `{${props.join(' ')}}` : ''}`;
}

/** alphaTex source for an arrangement (rendered by alphaTab). */
export function toAlphaTex(arr: Arrangement, opts: AlphaTexOptions = {}): string {
  const ctx = keyContext(arr.key);
  const ts = arr.timeSignature;
  const out: string[] = [];
  const title = opts.title === undefined ? (arr.title ?? '') : opts.title;
  const subtitle = opts.subtitle === undefined ? `${describeArrangement(arr)} · ${keyName(arr.key)}` : opts.subtitle;
  if (title) out.push(`\\title ${texString(title)}`);
  if (subtitle) out.push(`\\subtitle ${texString(subtitle)}`);
  if (opts.artist) out.push(`\\artist ${texString(opts.artist)}`);
  out.push(`\\tempo ${Math.max(20, Math.min(400, Math.round(arr.tempoBpm ?? 120)))}`);
  out.push('\\hidedynamics');

  const bars = arr.bars.length
    ? arr.bars
    : [{ index: 0, tick: 0, ticks: (1920 / ts.denominator) * ts.numerator, start_s: 0, end_s: 2, beats_s: [0], pickup: false }];
  const tracks: ArrTrack[] = arr.tracks.length
    ? arr.tracks
    : [{ id: 'empty', name: 'Score', instrument: arr.settings.instrument, clef: 'treble', staff: 'standard', notes: [] }];

  const showChords = opts.showChords ?? true;
  // Chord names go on the top staff: on guitar charts the fingered shape, else the sounding symbol.
  const chordAt = new Map<number, string>();
  if (showChords) {
    for (const c of arr.chords) {
      const name = arr.settings.instrument === 'guitar' ? c.shape : c.symbol;
      chordAt.set(c.tick, isNoChord(name) ? NO_CHORD : name);
    }
  }
  const splitAt = [...chordAt.keys()];
  const sectionAt = new Map<number, string>();
  for (const s of arr.sections ?? []) if (!sectionAt.has(s.start_bar)) sectionAt.set(s.start_bar, s.label);
  const diagrams = (opts.chordDiagrams ?? true) && arr.settings.instrument === 'guitar';

  tracks.forEach((track, ti) => {
    const program = PROGRAMS[track.instrument];
    out.push(`\\track (${texString(track.name)} ${texString(SHORT_NAMES[track.name] ?? track.name.slice(0, 4))}) { instrument ${program} }`);
    const plans = planStaves(track, opts, ti === 0 && showChords);
    plans.forEach((plan, si) => {
      const first = ti === 0 && si === 0;
      out.push(`\\staff {${plan.flags}}`);
      if (track.tuning) {
        out.push(`\\tuning (${tuningNames(track.tuning)})`);
        if (track.capo) out.push(`\\capo ${track.capo}`);
      }
      if (plan.carriesChords && diagrams && track.tuning) {
        const defined = new Set<string>();
        for (const c of arr.chords) {
          if (!c.diagram || defined.has(c.shape) || isNoChord(c.shape)) continue;
          defined.add(c.shape);
          const frets = c.diagram.frets.map((f) => (f < 0 ? 'x' : String(f))).join(' ');
          const props = [`firstfret ${Math.max(1, c.diagram.baseFret)}`];
          if (c.diagram.barres.length) props.push(`barre ${c.diagram.barres.join(' ')}`);
          out.push(`\\chord (${texString(c.shape)} ${frets}) { ${props.join(' ')} }`);
        }
      }
      const head: string[] = [];
      if (first) {
        head.push(`\\ts (${ts.numerator} ${ts.denominator})`);
        if (bars[0].pickup) head.push('\\ac');
      }
      head.push(`\\ks ${alphaTexKeySignature(arr.key)}`);
      // Fretted staves: alphaTab writes guitar and bass an octave above sounding pitch itself.
      head.push(plan.fretted ? (plan.clef === 'bass' ? '\\clef f4' : '\\clef g2') : clefTex(plan.clef));
      if (plan.pitched) head.push('\\accidentals explicit');
      out.push(head.join(' '));

      const written = writeBars(plan.notes, bars, ts, { splitAt: plan.carriesChords ? splitAt : [] });
      let overridden = false;
      written.forEach((wb, bi) => {
        const meta: string[] = [];
        if (first) {
          if (wb.timeSignature) {
            meta.push(`\\ts (${wb.timeSignature.numerator} ${wb.timeSignature.denominator})`);
            overridden = true;
          } else if (overridden) {
            meta.push(`\\ts (${ts.numerator} ${ts.denominator})`);
            overridden = false;
          }
          const label = sectionAt.get(bi);
          if (label) meta.push(`\\section (${texString(label)})`);
        }
        const beats = wb.beats.map((b) => beatToken(b, plan, ctx, chordAt));
        out.push(`${meta.length ? `${meta.join(' ')} ` : ''}${beats.join(' ')} |`);
      });
    });
  });
  return `${out.join('\n')}\n`;
}
