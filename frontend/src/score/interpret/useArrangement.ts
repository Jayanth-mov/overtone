/**
 * React binding of the interpretation engine: the arrangement of the selected
 * song for the current Interpretation settings. The Sheet, Chords & Lyrics
 * and Interpretation panels (and practice mode) share one cached computation.
 */
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { Score, Song } from '../types';
import { selectSelectedScore, selectSelectedSong, useLibrary } from '../../state/library';
import { useInterpretation, type InterpretationState } from '../../state/interpretation';
import { arrange } from './arrange';
import type { Arrangement, ArrangementSettings } from './types';

export function settingsFromState(
  s: Pick<InterpretationState, 'instrument' | 'level' | 'transpose' | 'capo' | 'vocalRange' | 'simpleChords' | 'notation'>,
): ArrangementSettings {
  return {
    instrument: s.instrument,
    level: s.level,
    transpose: s.transpose,
    capo: s.capo,
    vocalRange: s.instrument === 'voice' ? s.vocalRange : null,
    simpleChords: s.simpleChords,
    notation: s.notation,
  };
}

export interface ArrangementResult {
  arrangement: Arrangement | null;
  error: string | null;
}

const CACHE_SIZE = 8;
const cache: { score: Score; key: string; result: ArrangementResult }[] = [];

/** Memoised `arrange()` (keyed by score object and settings); errors are caught and reported. */
export function getArrangement(score: Score, settings: ArrangementSettings): ArrangementResult {
  const key = JSON.stringify(settings);
  const hit = cache.find((c) => c.score === score && c.key === key);
  if (hit) return hit.result;
  let result: ArrangementResult;
  try {
    result = { arrangement: arrange(score, settings), error: null };
  } catch (err) {
    console.error('arrange failed', err);
    result = { arrangement: null, error: err instanceof Error ? err.message : String(err) };
  }
  cache.unshift({ score, key, result });
  if (cache.length > CACHE_SIZE) cache.pop();
  return result;
}

/** The current settings as ArrangementSettings (stable while nothing relevant changes). */
export function useArrangementSettings(): ArrangementSettings {
  return useInterpretation(useShallow(settingsFromState));
}

export interface UseArrangement extends ArrangementResult {
  song: Song | null;
  score: Score | null;
  settings: ArrangementSettings;
}

export function useArrangement(): UseArrangement {
  const score = useLibrary(selectSelectedScore);
  const song = useLibrary(selectSelectedSong);
  const settings = useArrangementSettings();
  const result = useMemo<ArrangementResult>(
    () => (score ? getArrangement(score, settings) : { arrangement: null, error: null }),
    [score, settings],
  );
  return { song, score, settings, ...result };
}
