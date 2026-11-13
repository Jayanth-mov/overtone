# Interpretation engine (`src/score/interpret`)

Pure TypeScript (no DOM): turns the smart lead sheet (`Score`, spec §4.3) into what one player reads and plays (spec §8), then into alphaTex for the Sheet panel.

```ts
import { arrange, toAlphaTex } from '@/score/interpret';
const arr = arrange(score, { instrument: 'guitar', level: 'easy', transpose: 2, capo: 'auto', vocalRange: null, simpleChords: false, notation: 'both' });
const tex = toAlphaTex(arr, { showLyrics: true, showChords: true });
```

React code uses `useArrangement()` from `./useArrangement` (one cached computation for the selected song and the Interpretation settings, shared by the Sheet, Chords & Lyrics and Interpretation panels; practice mode can use it too).

## Files

| File | What |
|---|---|
| `types.ts` | the contract: `ArrangementSettings`, `Arrangement`, `ArrTrack`, `ArrNote`, `ArrChord` |
| `arrange.ts` | instruments × levels (the §8 table), capo resolution, validation |
| `alphatex.ts` | `toAlphaTex()`: one alphaTab master bar per score bar (pickup = anacrusis) |
| `barwriter.ts` | splits notes at bar lines, beat-group and beat boundaries with ties; fills rests; triplets stay inside a beat; every bar adds up exactly |
| `meter.ts` | bar/beat/beat-group structure and metric levels of positions |
| `rhythm.ts` | level grids (8ths easy, 16ths medium, as transcribed full), one-voice clean-up, triplet regularisation |
| `music.ts` | pitch classes, key signatures, key-aware spelling, key transposition |
| `chords.ts` | chord-symbol maths on tonal: parse, transpose (root spelled for the key, slash bass relative to the root), simplify, chord tones |
| `guitar.ts` | chords-db shapes and their difficulty, capo search (frets 0–7, weighted by chord duration) |
| `fingering.ts` | tab fingering: Viterbi over (fingering × hand position) |
| `piano.ts` | closest-inversion voicings, hand split for transcribed parts |
| `voice.ts` | vocal range fitting |
| `levels.ts` | level limits (grid, notes per beat, simultaneous notes, span, max fret, stretch) and validation |
| `fixtures.ts`, `testkit.ts`, `testdata/` | test inputs only (synthetic scores; real score-builder output for `fixtures/synth_pop` and `fixtures/synth_waltz`) |

## Conventions

- Ticks at PPQ 480 on the score's own bars; `ArrNote.start_s/end_s` keep the performed time of the source note (generated notes use the tempo map).
- Melody-derived notes carry `ArrNote.confidence` (the transcription confidence of the source melody note; a merged note keeps the one of the note it kept). Practice mode leaves notes below 0.25 unscored.
- Within a track (and a piano hand) notes form one homophonic voice; `toAlphaTex` relies on it.
- Strings are numbered from 1 = highest; frets are counted from the capo (as alphaTab and guitarists do). Sounding pitch = `tuning[string-1] + capo + fret`.
- Guitar chord names on the sheet and chart are the fingered shapes (`ArrChord.shape`); `symbol` is always the sounding chord.
- Vocal range: `arrange` moves the vocal line by octaves into `settings.vocalRange`; a key change for a range is chosen by `fitToRange()` and applied through `transpose` (the "Fit to my range" button), so the key shown, the notation and the linked playback transpose agree. `fitToRange` minimises, in order: semitones outside the range (duration-weighted), the size of the key change (a melody that already fits keeps the song key), then how centred the melody sits.
- "Root and fifth" patterns (bass medium, the piano left hand at full level without a transcription) use the chord's own fifth (`chordFifthPc`: perfect, diminished or augmented, so Bdim → F, Caug → G♯), and the piano left hand is built on the slash bass from chord tones (G/B → B2 D3 G3).
- Easy level snaps chord changes to beats and uses triad symbols; levels are validated and every violated limit becomes one readable warning.

## Tests

`npx vitest run src/score/interpret` (~630 tests): bar sums for every instrument × level × fixture (synthetic, edge cases, real builder output), every generated alphaTex parsed by alphaTab itself (no diagnostics, every bar of every staff exact, pitches/ties/lyrics/chords round-trip), transposition and spelling, capo search, fingering playability, voicings (including slash, diminished and augmented chords in bass and left-hand patterns), range fitting, determinism.

Panels: `npx vitest run src/panels/sheet src/panels/chords src/panels/interpretation`; in Chrome: `e2e/sheet-panels.spec.ts` (see its header), which also checks that the sheet cursor stays visible in the horizontal layout and that the sheet and the chord chart follow playback and seeks.

## Libraries and licences

No model weights. alphaTab 1.9 (MPL-2.0; shows a non-removable "alphaTab.net" credit on scores over 10 bars), tonal (MIT), @tombatossals/chords-db (MIT), svguitar (MIT).
