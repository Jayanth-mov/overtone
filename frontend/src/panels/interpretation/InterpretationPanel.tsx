/**
 * Interpretation panel (right side, styled after Audition's Essential Sound):
 * what you want to play and how hard: instrument, level, key (transpose with
 * an optional link to playback), capo, vocal range and notation options.
 * Settings live in src/state/interpretation.ts; every panel reads them.
 */
import type { ReactNode } from 'react';
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import clsx from 'clsx';
import {
  AlertTriangle,
  Guitar,
  GuitarElectric,
  Link2,
  Minus,
  MicVocal,
  Piano,
  Plus,
  RotateCcw,
  Unlink,
  WandSparkles,
} from 'lucide-react';
import { fitToRange, keyName, midiName, prettyAccidentals, transposeKey } from '../../score/interpret';
import { useArrangement } from '../../score/interpret/useArrangement';
import {
  MAX_CAPO,
  TRANSPOSE_LIMIT,
  VOCAL_RANGES,
  useInterpretation,
  type Instrument,
  type Level,
  type NotationStyle,
} from '../../state/interpretation';
import { Segmented, Toggle } from './controls';
import './InterpretationPanel.css';

const INSTRUMENT_BUTTONS: { id: Instrument; label: string; icon: ReactNode }[] = [
  { id: 'voice', label: 'Voice', icon: <MicVocal size={18} /> },
  { id: 'piano', label: 'Piano', icon: <Piano size={18} /> },
  { id: 'guitar', label: 'Guitar', icon: <Guitar size={18} /> },
  { id: 'bass', label: 'Bass', icon: <GuitarElectric size={18} /> },
];

const LEVEL_TEXT: Record<Instrument, Record<Level, string>> = {
  voice: {
    easy: 'Melody on an eighth-note grid in your range, lyrics, simple chords.',
    medium: 'Sixteenth-note rhythms and all the chords.',
    full: 'The melody as transcribed, triplets included.',
  },
  piano: {
    easy: 'Melody in the right hand, chord roots in the left.',
    medium: 'Melody over blocked triads in the closest inversion.',
    full: 'The transcribed piano part, or the melody with fuller voicings.',
  },
  guitar: {
    easy: 'Open chords with an automatic capo, strum slashes and diagrams.',
    medium: 'All chords, barre and sevenths included, plus the melody as tab.',
    full: 'The transcribed guitar part as tab.',
  },
  bass: {
    easy: 'Roots on every chord change.',
    medium: 'Roots and fifths following the bass rhythm.',
    full: 'The transcribed bass part as tab.',
  },
};

function signed(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

function rangeLabel(low: number, high: number): string {
  return `${prettyAccidentals(midiName(low))}–${prettyAccidentals(midiName(high))}`;
}

export default function InterpretationPanel() {
  const s = useInterpretation(
    useShallow((st) => ({
      instrument: st.instrument,
      level: st.level,
      transpose: st.transpose,
      linkAudio: st.linkAudio,
      capo: st.capo,
      vocalRange: st.vocalRange,
      notation: st.notation,
      showLyrics: st.showLyrics,
      showChords: st.showChords,
      simpleChords: st.simpleChords,
      set: st.set,
      reset: st.reset,
    })),
  );
  const { score, arrangement } = useArrangement();

  const songKey = score?.key ?? null;
  const resultKey = songKey ? transposeKey(songKey, s.transpose) : null;
  const fretted = s.instrument === 'guitar' || s.instrument === 'bass';
  const melody = useMemo(() => (score ? score.melody.map((n) => ({ midi: n.midi, dur: n.dur })) : []), [score]);
  const fit = useMemo(() => (s.vocalRange && melody.length ? fitToRange(melody, s.vocalRange) : null), [melody, s.vocalRange]);

  const capoChoice = arrangement?.capo ?? null;
  const bestCapo = capoChoice ? capoChoice.costs.indexOf(Math.min(...capoChoice.costs)) : null;
  const shapes = arrangement && s.instrument === 'guitar' ? [...new Set(arrangement.chords.map((c) => c.shape).filter((n) => n !== 'N.C.'))].slice(0, 5) : [];
  const outside =
    arrangement && s.vocalRange && arrangement.settings.instrument === 'voice'
      ? (arrangement.tracks[0]?.notes ?? []).filter((n) => n.midi < s.vocalRange!.low || n.midi > s.vocalRange!.high).length
      : 0;

  const step = (d: number) => s.set({ transpose: s.transpose + d });

  return (
    <div className="ot-interp" data-testid="interpretation-panel">
      <div className="ot-interp-scroll">
        <p className="ot-interp-lead">What do you want to play?</p>
        <div className="ot-interp-instruments" role="radiogroup" aria-label="Instrument">
          {INSTRUMENT_BUTTONS.map((b) => (
            <button
              key={b.id}
              type="button"
              role="radio"
              aria-checked={s.instrument === b.id}
              className={clsx('ot-interp-inst', s.instrument === b.id && 'is-on')}
              onClick={() => s.set({ instrument: b.id })}
              data-testid={`instrument-${b.id}`}
            >
              {b.icon}
              <span>{b.label}</span>
            </button>
          ))}
        </div>

        <section className="ot-interp-sec">
          <h4>Level</h4>
          <Segmented<Level>
            size="lg"
            ariaLabel="Level"
            value={s.level}
            onChange={(v) => s.set({ level: v })}
            options={[
              { value: 'easy', label: 'Easy' },
              { value: 'medium', label: 'Medium' },
              { value: 'full', label: 'Full' },
            ]}
            testId="level"
          />
          <p className="ot-interp-help">{LEVEL_TEXT[s.instrument][s.level]}</p>
        </section>

        <section className="ot-interp-sec">
          <h4>
            Key
            <button
              type="button"
              className={clsx('ot-interp-link', s.linkAudio && 'is-on')}
              onClick={() => s.set({ linkAudio: !s.linkAudio })}
              title={s.linkAudio ? 'Playback follows the key (click to unlink)' : 'Playback keeps the song key (click to link)'}
              aria-pressed={s.linkAudio}
              data-testid="link-playback"
            >
              {s.linkAudio ? <Link2 size={12} /> : <Unlink size={12} />}
              {s.linkAudio ? 'Playback linked' : 'Playback unlinked'}
            </button>
          </h4>
          <div className="ot-interp-key">
            <button type="button" className="ot-interp-step" onClick={() => step(-1)} disabled={s.transpose <= -TRANSPOSE_LIMIT} aria-label="Transpose down" data-testid="transpose-down">
              <Minus size={14} />
            </button>
            <div className="ot-interp-keyval">
              <span className="ot-interp-keyname" data-testid="key-name">
                {resultKey ? keyName(resultKey) : '—'}
              </span>
              <span className="ot-interp-semis" data-testid="transpose-value">
                {s.transpose === 0 ? 'song key' : `${signed(s.transpose)} semitone${Math.abs(s.transpose) === 1 ? '' : 's'}`}
              </span>
            </div>
            <button type="button" className="ot-interp-step" onClick={() => step(1)} disabled={s.transpose >= TRANSPOSE_LIMIT} aria-label="Transpose up" data-testid="transpose-up">
              <Plus size={14} />
            </button>
            <button type="button" className="ot-interp-step is-small" onClick={() => s.set({ transpose: 0 })} disabled={s.transpose === 0} title="Back to the song key" aria-label="Back to the song key">
              <RotateCcw size={12} />
            </button>
          </div>
          {songKey && s.transpose !== 0 && <p className="ot-interp-help">Song key: {keyName(songKey)}</p>}
        </section>

        {s.instrument === 'guitar' && (
          <section className="ot-interp-sec">
            <h4>Capo</h4>
            <Segmented<string>
              size="sm"
              ariaLabel="Capo"
              className="ot-interp-capo"
              value={String(s.capo)}
              onChange={(v) => s.set({ capo: v === 'auto' ? 'auto' : Number(v) })}
              options={[
                { value: 'auto', label: 'Auto', title: 'Pick the fret with the easiest shapes' },
                ...Array.from({ length: MAX_CAPO + 1 }, (_, i) => ({ value: String(i), label: String(i), title: i === 0 ? 'No capo' : `Capo on fret ${i}` })),
              ]}
              testId="capo"
            />
            <p className="ot-interp-help" data-testid="capo-info">
              {capoChoice
                ? `${capoChoice.auto ? 'Auto: ' : ''}${capoChoice.fret === 0 ? 'no capo' : `capo ${capoChoice.fret}`}${shapes.length ? ` · ${shapes.join(' ')} shapes` : ''}${
                    !capoChoice.auto && bestCapo !== null && bestCapo !== capoChoice.fret ? ` · easiest is ${bestCapo === 0 ? 'no capo' : `capo ${bestCapo}`}` : ''
                  }`
                : 'Shapes appear when a song is selected.'}
            </p>
          </section>
        )}

        {s.instrument === 'voice' && (
          <section className="ot-interp-sec">
            <h4>Vocal range</h4>
            <div className="ot-interp-range">
              <select
                className="ot-interp-select"
                value={s.vocalRange?.label ?? ''}
                onChange={(e) => s.set({ vocalRange: VOCAL_RANGES.find((r) => r.label === e.target.value) ?? null })}
                aria-label="Vocal range"
                data-testid="vocal-range"
              >
                <option value="">As written</option>
                {VOCAL_RANGES.map((r) => (
                  <option key={r.label} value={r.label}>
                    {r.label} ({rangeLabel(r.low, r.high)})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="ot-interp-btn"
                disabled={!fit}
                onClick={() => fit && s.set({ transpose: fit.transpose })}
                title="Change key so the melody fits your range"
                data-testid="fit-range"
              >
                <WandSparkles size={13} /> Fit to my range
              </button>
            </div>
            <p className="ot-interp-help" data-testid="range-info">
              {arrangement?.melodyRange && s.vocalRange
                ? `Melody ${rangeLabel(arrangement.melodyRange.low, arrangement.melodyRange.high)} · ${
                    outside === 0 ? 'fits your range' : `${outside} note${outside === 1 ? '' : 's'} outside`
                  }${outside > 0 && fit && fit.transpose !== s.transpose ? ` · best key change ${signed(fit.transpose)}` : ''}`
                : arrangement?.melodyRange
                  ? `Melody ${rangeLabel(arrangement.melodyRange.low, arrangement.melodyRange.high)}`
                  : 'Choose your range to move the melody into it.'}
            </p>
          </section>
        )}

        <section className="ot-interp-sec">
          <h4>Notation</h4>
          <Segmented<NotationStyle>
            size="lg"
            ariaLabel="Notation"
            value={fretted ? s.notation : 'standard'}
            onChange={(v) => s.set({ notation: v })}
            options={[
              { value: 'standard', label: 'Standard' },
              { value: 'tab', label: 'Tab', disabled: !fretted, title: fretted ? undefined : 'Tab is for guitar and bass' },
              { value: 'both', label: 'Both', disabled: !fretted, title: fretted ? undefined : 'Tab is for guitar and bass' },
            ]}
            testId="notation"
          />
          <div className="ot-interp-toggles">
            <Toggle checked={s.simpleChords} onChange={(v) => s.set({ simpleChords: v })} label="Simple chords" title="Triads only (Am7 → Am)" testId="simple-chords" />
            <Toggle checked={s.showLyrics} onChange={(v) => s.set({ showLyrics: v })} label="Show lyrics" testId="show-lyrics" />
            <Toggle checked={s.showChords} onChange={(v) => s.set({ showChords: v })} label="Show chords" testId="show-chords" />
          </div>
        </section>

        {arrangement && arrangement.warnings.length > 0 && (
          <section className="ot-interp-sec ot-interp-warnings" data-testid="interp-warnings">
            <h4>Notes</h4>
            <ul>
              {arrangement.warnings.map((w) => (
                <li key={w}>
                  <AlertTriangle size={12} /> {w}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <div className="ot-interp-footer">
        <button type="button" className="ot-interp-btn" onClick={() => s.reset()} title="Song key, medium level, automatic capo">
          <RotateCcw size={12} /> Reset
        </button>
      </div>
    </div>
  );
}
