# Practice mode (`src/practice`, `src/panels/practice`, `src/state/practice.ts`)

Spec: `docs/spec.md` §9. Sing with a pitch lane, play piano on a MIDI keyboard, or strum
guitar chords into the microphone, scored live against **the same arrangement the Sheet
shows** (`arrange(score, settings)` with the Interpretation panel's settings).

No model weights. Libraries: pitchy (MIT, McLeod pitch method), tonal (MIT, chord
spelling), @tombatossals/chords-db (MIT, fallback fingerings), lucide-react (ISC).

## Layout

| File | Role |
|---|---|
| `session.ts` | `practice` singleton: inputs, clock mapping, scorers, engine (mix, wait mode, loops), results, debug hook `window.__overtone.practice` |
| `commands.ts` | `practice.start` · `practice.stop` · `practice.toggle` (⇧P) · `practice.recalibrate` · `practice.mode.*` |
| `targets.ts` | arrangement → targets (vocal track, piano hands, guitar chords), sections |
| `clock.ts` | `SongClock`: (performance time, AudioContext time) → song seconds |
| `latency.ts` | latency model (below) |
| `audio/mic.ts` · `audio/captureWorklet.ts` | getUserMedia (echo cancellation, noise suppression, AGC off) → AudioWorklet capture with context frame stamps + AnalyserNode |
| `audio/pitchTracker.ts` | pitchy on the main thread, 43 ms window, 10 ms hop (~0.2 ms/frame) |
| `audio/calibration.ts` | chirp train through the engine's context, FFT cross-correlation, outlier rejection |
| `midi.ts` | Web MIDI input, message parsing |
| `scoring/sing.ts` · `piano.ts` · `chroma.ts` · `guitar.ts` · `results.ts` | pure, unit-tested scoring |
| `session.test.ts` | the controller against the audio module's fake engine and a fake MIDI keyboard on a stepped clock |
| `storage.ts` | best scores per song/mode/section, calibration per mic (localStorage) |
| `dev/fixtures.ts` · `dev/harness.html` | synthetic songs/WAVs; stand-alone panel page for e2e and screenshots (`?demo` = no backend) |

The practice mode **is** the Interpretation instrument: voice → Sing, piano → Piano,
guitar → Guitar (bass has no practice mode). The mode buttons set `useInterpretation.instrument`,
so the Sheet always shows what is being scored.

## Timing model

`engine.getTime()` is the song position being *heard* (the engine subtracts its estimate of
the output latency L_eng). Inputs arrive late, so every input is stamped and mapped through a
history of anchors `(performance.now(), ctx.currentTime, getTime())`; a query takes the median
intercept of nearby anchors in the same continuous stretch (seeks, loop wraps, play/pause and
speed changes split stretches). Play and resume have a lead-in: the engine reports `playing`
at once but the position holds for ≈ 70 ms (direct) or ≈ 230 ms (time-stretched) before it
moves. Anchors that did not advance are left out of the fit when the stretch has moving ones
(otherwise readings right after every resume came out up to ~110 ms late at 70 % speed); an
all-hold stretch reads as the held position.

Calibration measures the round trip RT = L_out + L_in on the context clock.

- **Microphone** frames carry context-frame stamps from the worklet. A frame at context time c
  was sung while hearing audio rendered at c − RT, so we read the clock at `c − (RT − L_eng) − trim`.
  Uncalibrated, RT ≈ L_eng + track-reported input latency (default 12 ms).
- **MIDI** has no input latency, but the player hears audio that is L_out old and L_out may differ
  from L_eng (Bluetooth, interfaces). We read at `p − (L_out − L_eng) − trim` with L_out ≈ RT − L_in
  when calibrated, else L_eng.
- Separate manual trims for mic and MIDI (positive = "I'm judged late"). Piano results suggest a
  trim when presses are consistently early/late (|median| ≥ 12 ms, σ < 45 ms, n ≥ 8).
- Windows are real time: a ±40 ms window is ±40 × speed ms of song time.
- A piano target is marked missed only `MIDI_SETTLE_SEC` (50 ms) after its window closed: a key
  press reaches the page a little after it happened, and one inside the window must still find
  its note pending.

## Scoring

- **Sing**: octave-folded cents vs the target; each frame's deviation is averaged over ±75 ms of
  real time within the note (measures the centre of a vibrato), then compared with the tolerance
  (easy ±100, normal ±50, strict ±25 cents). A note is hit once ≥ 40 % of its duration was in
  tolerance; missed when it ends without. Notes with transcription confidence < 0.25 are drawn
  dashed and not scored (`ArrNote.confidence` from `arrange()`; arrangements without it are
  matched to `score.melody` by start time). Accuracy = hits / judged. A note already under way when judging
  starts (take start, a seek or loop wrap into it, a loop that cuts it) is judged only when
  ≥ 75 % of it is still ahead, else skipped. Onset timing (histogram) is the first moment the
  note was in tune by a look-ahead average; reaching its pitch up to 150 ms before it starts and
  holding it into the note counts as an early (negative) entry, except across repeated pitch
  classes, where an early entry cannot be told from the held previous note. Judged notes show
  their mean deviation on the lane when there is room.
- **Piano**: each note-on matches the closest pending target of the same pitch within ±70 ms
  (perfect ≤ 40 ms). Unmatched: *wrong* if a target was due, else *extra*; other-hand notes are
  ignored. Targets whose window passes are missed. Accuracy = hits / (judged + wrong + extra).
  Wait mode pauses the engine at each chord onset until its keys are pressed. `pause()` holds at
  the position being rendered, one output latency ahead of what is heard, so the pause is
  triggered when that position (`engine.getRenderedTime()`) reaches 10 ms (real time) before the
  chord: the sound stops at the chord, also with a large output latency. While waiting, a
  chord key that was already accepted (re-striking the chord) and a key of the hand that is not
  being practiced are ignored; other keys are wrong. Pressing play during a wait skips that chord
  (its notes are missed). The count-in is off while wait mode is on during a piano take, also
  when the Wait button is toggled mid-take, and restored at stop.
- **MIDI input**: one remembered keyboard or all inputs; a remembered keyboard that is not
  connected right now falls back to all inputs (it must never silence the keyboard in use).
- **Guitar**: AnalyserNode (16384-point) → spectral peaks → overtone suppression → chroma every
  40 ms. A chord passes when 2 consecutive loud frames have ≥ 60 % of its pitch classes present
  (≥ 20 % of max), no strong foreign class (≥ 35 %), **and** its root present, with a lower
  foreign threshold (15 %) for a semitone neighbour of a *missing* chord tone (E for Em). The
  window opens 150 ms early. On synthetic strums of 20 chords × 2 voicings under four mic
  conditions: 98.8–99.6 % of correct chords pass, 0.7–0.9 % of wrong triads do.
- Takes judge only from where playback starts, and only inside an active loop; the loop limit
  holds across wraps. Switching the loop off (or replacing it) mid-take judges the rest of the
  song again. Seeking/looping back re-opens notes (latest attempt counts); jumping forward skips
  the notes jumped over, also when the seek happened while paused.
- With playback unlinked from the sheet's key (Interpretation "Playback linked" off) the status
  line says that you are scored on the sheet's key, not on what you hear.
- The player's own stem (vocals / piano / guitar) is lowered to a per-mode level during a take
  and restored afterwards unless the player moved that fader meanwhile. A stem still decoding
  when the take starts (the engine decodes stems one by one after the mix) is lowered as soon as
  it arrives.
- Best overall score per song + mode counts takes that judged ≥ 50 % of the targets (and ≥ 8);
  per-section bests count any take that covered half the section.

## Tests

```
cd frontend
npx vitest run src/practice src/panels/practice          # unit, component and session-controller tests
# dev server without hot reload (edits elsewhere must not reload the page mid-test)
npx vite --config src/practice/dev/vite.e2e.config.ts --port 5185 --strictPort &
PRACTICE_URL=http://127.0.0.1:5185 npx playwright test e2e/practice-sing.spec.ts \
  e2e/practice-guitar.spec.ts e2e/practice-piano.spec.ts e2e/practice-setup.spec.ts
# the same specs inside the full app shell instead of the stand-alone harness:
PRACTICE_E2E_APP=1 PRACTICE_URL=http://127.0.0.1:5185 npx playwright test e2e/practice-*.spec.ts
```

The e2e specs run Chrome with `--use-fake-device-for-media-stream` and
`--use-file-for-fake-audio-capture` (generated WAVs in `.cache/practice-e2e/`), a fake Web MIDI
keyboard, and a mocked API (`src/practice/dev/e2e.ts`); screenshots land in `.cache/practice-e2e/`.
Without `PRACTICE_URL` they use `OVERTONE_URL` (the backend-served app) and fall back to the app
page when the harness is not served.

## Limits

- Calibration needs an acoustic path (speakers, or an earcup held to the mic). It is verified
  against a simulated context in unit tests; headless Chrome can only exercise its failure path.
- Guitar checking is verified on synthetic spectra and a synthetic strum through Chrome's fake
  mic, not yet in a real room (spec §13 open question).
- Pitch tracking is monophonic (pitchy); a backing track leaking into the mic (no headphones)
  degrades it, hence the headphones reminder.
