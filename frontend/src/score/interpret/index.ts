/**
 * Interpretation engine (spec §8): `arrange(score, settings)` builds what one
 * player reads and plays; `toAlphaTex(arrangement)` turns it into alphaTex for
 * the Sheet panel. Pure TypeScript, no DOM.
 */
export * from './types';
export { arrange, describeArrangement } from './arrange';
export { toAlphaTex, texString, type AlphaTexOptions } from './alphatex';
export { writeBars, groupEvents, barSums, type WrittenBar, type WrittenBeat, type WrittenNote } from './barwriter';
export {
  NO_CHORD,
  chordFifthPc,
  chordTones,
  isNoChord,
  parseChordSymbol,
  prettyChord,
  simplifySuffix,
  transposeChord,
  type ChordTones,
  type ParsedChord,
} from './chords';
export { GUITAR_TUNING, BASS_TUNING, bestShape, searchCapo, shapesFor, shapeDifficulty, type GuitarShape } from './guitar';
export { fingerEvents, type FretChoice } from './fingering';
export { levelLimits, validateTrack, type LevelLimits } from './levels';
export { meterOf, type Meter } from './meter';
export {
  keyContext,
  keyName,
  keyShortName,
  midiName,
  prettyAccidentals,
  spellMidi,
  spellPc,
  transposeKey,
} from './music';
export { closestVoicing, splitHands } from './piano';
export { fitToRange, bestOctaveShift, type RangeFit } from './voice';
