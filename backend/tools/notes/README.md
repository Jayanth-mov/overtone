# overtone-notes: instrument note transcription

Pipeline stage 7 (`notes`, docs/spec.md §3.1-3.3). Turns one separated stem into
`notes.<part>.json` (`NotesFile` in `backend/overtone/schema.py`): notes in seconds
(`start`, `end`, `midi`, `velocity` 1-127) plus sustain-pedal spans for piano.

| Part | Model | Runs on | Clean-up |
|---|---|---|---|
| `piano` | **Transkun v2** (transkun 2.0.1) | Apple GPU (MPS), CPU fallback | level gate |
| `guitar` | **Basic Pitch** (basic-pitch 0.4.0, ICASSP-2022 model as ONNX) | CPU (ONNX Runtime) | range D2-E6, at most 6 voices, fragment merge, level gate |
| `bass` | Basic Pitch | CPU | range B0-G4, onsets snapped to the audio's transients, harmonics removed, **one note at a time**, octave check, releases from the audio, level gate |
| `other` | Basic Pitch | CPU | onset-less fragments merged, harmonic ghosts removed, slow attacks extended back, level gate |

`pedal` is always empty for non-piano parts. The tool reports seconds only; the score builder
quantizes to the beat grid.

## Command line

Run from this folder (the package is not installed), after `. scripts/env.sh` in the project root:

```sh
cd backend/tools/notes
uv run --project . python -m overtone_notes setup --out "$OVERTONE_ROOT/.cache/setup/notes"
"$OVERTONE_ROOT/scripts/mlrun" uv run --project . python -m overtone_notes transcribe \
    --input "$OVERTONE_ROOT/data/songs/<id>/stems/bass.wav" --part bass --out "$OVERTONE_ROOT/.cache/notes/out"
```

| Command | Options | Result |
|---|---|---|
| `setup` | `--out DIR` `[--quality fast\|best\|all]` `[--models-dir DIR]` | copies the weights out of the pinned wheels into `<models-dir>/notes/`, checks their SHA-256, loads both models once; idempotent. `result.files` lists the three weight files. `--quality` is accepted for the common contract; every quality uses the same models. |
| `transcribe` | `--input FILE --part piano\|guitar\|bass\|other --out DIR` `[--device auto\|mps\|cpu]` `[--models-dir DIR]` `[--engine auto\|transkun\|basic-pitch]` | `DIR/notes.<part>.json` |

- **stdout is JSON Lines only** (spec §3.2): `progress` (Transkun reports per 16 s segment), `log`,
  then `result` (`files`: the absolute path of the result file) or `error`. Anything a library prints
  to stdout is redirected to stderr at the file-descriptor level.
- Exit codes: `0` ok; `2` bad arguments or unusable input (missing, unreadable, empty); `1` anything
  else (model files corrupt, unexpected failure; traceback on stderr). An `error` event always comes first.
- `--device` only affects Transkun: `auto` = MPS when PyTorch can use it, else CPU. If Transkun fails on
  MPS at run time the file is transcribed again on the CPU (a `warning` log says so). Basic Pitch always
  runs on the CPU: it is fast enough (below) and deterministic there.
- `--models-dir` defaults to `$OVERTONE_MODELS_DIR`. Weights are taken from `<models-dir>/notes/` when
  present and valid, else straight from the installed wheels, so `transcribe` works before `setup` and
  never needs the network.
- `--engine` overrides the model for a part (for experiments, e.g. Basic Pitch on a piano stem).
- Input: anything libsndfile reads (WAV, FLAC, AIFF, OGG, MP3), any sample rate, mono or stereo. A
  digitally silent stem gives an empty, valid result and a `warning` log.
- The result is written to `.notes.<part>.json.partial` and renamed, so a killed run leaves nothing.
- `elapsed_s` in the result is the whole run, imports included.

## Models and licences

| Model | Files (in `models/notes/`) | Licence |
|---|---|---|
| Transkun v2, Yujia Yan ([Yujia-Yan/Transkun](https://github.com/Yujia-Yan/Transkun)), shipped in the `transkun==2.0.1` wheel | `transkun-2.0/2.0.pt` (56.4 MB, SHA-256 `50a80010…`), `transkun-2.0/2.0.conf` | Code and weights MIT. 🟡 Trained on MAESTRO (CC BY-NC-SA 4.0): fine for this personal build, ask a lawyer before any commercial use. |
| Basic Pitch ICASSP-2022, Spotify ([spotify/basic-pitch](https://github.com/spotify/basic-pitch)), shipped in the `basic-pitch==0.4.0` wheel | `basic-pitch-icassp2022/nmp.onnx` (230 KB, SHA-256 `2c3c1d14…`) | Code and weights Apache-2.0. 🟡 Partly trained on datasets with non-commercial terms (research brief §3). |

Both wheels are pinned (Basic Pitch has had no release since Aug 2024). Only Basic Pitch's ONNX model
file is used: TensorFlow, Core ML Tools, librosa and resampy are kept out of the environment
(`override-dependencies` in `pyproject.toml`), and two pieces of upstream code are re-implemented in
`overtone_notes/basicpitch.py` (Apache-2.0 notice in the module): the windowing/stitching and the note
decoder (`output_to_notes_polyphonic`). A test checks the decoder against upstream's own function on
random posteriorgrams (identical notes, `tests/test_basicpitch.py`).

## How it works

### Piano: Transkun v2
`TransKun.transcribe` over 16 s segments with an 8 s hop; the semi-CRF decodes intervals for 88 keys
plus the sustain (CC64) and soft (CC67) pedals, with velocity and sub-frame onset/offset refinement. We
call the model's own `transcribe` and only wrap `transcribeFrames` for progress. Two adjustments:
- Activation checkpointing (a training-memory trick that `transkun` enables at inference too) is turned
  off. It changes nothing in the outputs, and in current PyTorch it imports `torch._dynamo` and with it
  `sympy`, which this environment deliberately leaves out (see `pyproject.toml`).
- Transkun normalizes every segment to unit variance, so in a separated stem it happily transcribes the
  faint residue of other instruments where the piano is silent. The **level gate** drops notes whose
  onset falls where the stem stays below -60 dBFS or 45 dB under its loud passages (all parts).

### Guitar, bass, other: Basic Pitch
1. **Model**: mono 22.05 kHz, 2 s windows with 30 frames of overlap, batched through ONNX Runtime. Frame
   times are computed exactly from the windowing (upstream's per-window correction is approximate).
2. **Notes**: upstream's decoder (onset peaks above a threshold start notes that last while the frame
   activation stays up; the "melodia trick" turns leftover energy into notes), plus one addition: two
   onset peaks of one pitch close together with no dip between them are one onset. Low notes often show
   a broad double bump, and upstream then keeps only the late one, 60-70 ms after the pluck.
3. **Part clean-up** (`parts.py` has every threshold):
   - *Onset refinement* (bass, other; `onsets.py`): a SuperFlux onset envelope (Böck & Widmer, DAFx
     2013) from the stem itself. Basic Pitch's constant-Q kernels are ~200 ms long at 80 Hz, so its
     bass onsets come out up to ~90 ms early; each onset snaps to the first strong transient within
     -40/+120 ms. A weak model onset with no transient at all is a continuation, not a new note (the
     model fires such onsets at releases and inside held, modulated sounds).
   - *Bass*: notes that are harmonics (octave, 12th, two octaves...) of a simultaneous lower note are
     removed (the lower note keeps the better onset); one note at a time (simultaneous candidates: the
     more confident wins; a new note ends the previous one; onset-less blips inside a note go); a note
     whose sub-octave the model hears nearly as strongly moves down an octave; and each note ends at its
     audible release (a fast drop of 8 dB below its sustain level that does not recover before the next
     note) instead of at the next onset, so detached lines stay detached.
   - *Guitar*: D2 (drop-D) to E6, at most six simultaneous notes (the weakest goes), short re-detections
     of one pitch merged.
   - *Other*: fragments of one pitch across gaps up to 150 ms merged; short, weak notes on a harmonic of
     a longer, stronger held note removed; onset-less notes start where their activation began to rise.
   - *Velocity*: the stem's level 30-90 ms after the onset relative to the part's loud notes
     (1.5 steps per dB, 0 dB = 100), scaled down for notes the model is unsure about. Transkun's
     velocities come from the model.

## Evaluation

`python -m overtone_notes.evaluate` transcribes the fixture stems through exactly the CLI's code path
and scores them with `mir_eval.transcription` (onset within 50 ms and pitch within 50 cents; "with
offsets" also needs the offset within 20 % of the note's length or 50 ms). `--stems-dir` scores other
stems against the same truth (e.g. separated from the fixture mix).

Measured 2026-11-12 (fixture A = `synth_pop`, 57 s; B = `synth_waltz`, 29.6 s; SoundFont-rendered).

**Ground-truth stems** (`fixtures/<slug>/stems/<part>.flac`):

| Fixture | Part | Model | Notes (est / truth) | Onset P / R / **F1** | F1 with offsets | Median onset error |
|---|---|---|---|---|---|---|
| A | piano | Transkun v2 (MPS) | 258 / 257 | 0.996 / 1.000 / **0.998** | 0.901 | −1.7 ms |
| B | piano | Transkun v2 (MPS) | 130 / 131 | 1.000 / 0.992 / **0.996** | 0.981 | −3.3 ms |
| A | bass | Basic Pitch | 114 / 114 | 1.000 / 1.000 / **1.000** | 1.000 | +7.5 ms |
| B | bass | Basic Pitch | 37 / 37 | 1.000 / 1.000 / **1.000** | 0.973 | −1.4 ms |
| A | guitar | Basic Pitch | 228 / 222 | 0.846 / 0.869 / **0.858** | 0.689 | +5.4 ms |
| A | other (pad) | Basic Pitch | 43 / 42 | 0.023 / 0.024 / **0.024** (0.282 within 150 ms) | 0.024 | +22 ms |

**Separated stems** (BS-RoFormer SW run on the fixture mix by the `separate` tool, scored against the same truth):

| Fixture | Part | Notes (est / truth) | Onset P / R / **F1** | F1 with offsets | Median onset error |
|---|---|---|---|---|---|
| A | piano | 261 / 257 | 0.981 / 0.996 / **0.988** | 0.402 | −5.5 ms |
| B | piano | 130 / 131 | 1.000 / 0.992 / **0.996** | 0.966 | −5.3 ms |
| A | bass | 114 / 114 | 1.000 / 1.000 / **1.000** | 1.000 | +7.0 ms |
| B | bass | 37 / 37 | 0.973 / 0.973 / **0.973** | 0.973 | +3.7 ms |
| A | guitar | 210 / 222 | 0.810 / 0.766 / **0.787** | 0.565 | +8.5 ms |
| A | other (pad) | 81 / 42 | 0.012 / 0.024 / **0.016** (0.065 within 150 ms) | 0.016 | |

**What the clean-up adds** (same ground-truth stems, onset F1 / F1 with offsets): upstream Basic Pitch
defaults with no clean-up give bass A 0.655 / 0.178 (every note also reported an octave and two octaves
up), bass B 0.737 / 0.711 (low notes 60-70 ms late), guitar A 0.831 / 0.658 and other A 0.000 (274
fragments for 42 pad notes). For piano, Basic Pitch scores 0.828 / 0.474 (A) and 0.879 / 0.152 (B)
against Transkun's 0.998 / 0.901 and 0.996 / 0.981.

Notes on the numbers:
- Piano offsets on fixture A (0.901): every miss is a long, quiet intro/outro note that Transkun ends
  0.1-1.1 s early; the SoundFont piano decays to near silence while the key is held and makes no damper
  sound at the release, unlike the real pianos Transkun was trained on. On the *separated* piano stem
  of fixture A the offsets drop to 0.402: notes end early by 168 ms at the median, because the
  separation thins out the piano's decay where it overlaps the pad and the guitar. Onsets are unaffected
  (0.988), and the score builder quantizes durations anyway.
- Transkun's velocities correlate with the truth at 0.73 (fixture B) but run ~18 higher on average:
  the model normalizes each 16 s segment, so its velocities are relative within a segment.
- Guitar (0.858) is close to the model's ceiling on this dense, staggered strumming: the best of 384
  settings in a sweep over thresholds, minimum length, melodia trick and onset inference reached 0.863.
  The misses are mostly weak top-string notes inside strums.
- The pad's notes are all found (each of the 42 is at least 80 % covered by one estimate of the right
  pitch; 43 estimates in all) but start late, by 200 ms at the median (105-290 ms): its attack rises so
  slowly that the model only reports it once it is well under way, so the 50 ms criterion fails.

## Speed (Apple M4, 10-core GPU)

Measured 2026-11-12 through the CLI on full songs separated by the `separate` tool (BS-RoFormer SW),
while other engineers' jobs were loading the machine (so these are conservative):

| Song | Part | Model, device | Notes | Model time | Whole run | Peak memory |
|---|---|---|---|---|---|---|
| "Feel (Stripped)", 240.6 s | piano | Transkun v2, MPS | 307 + 15 pedal spans | 19.8 s (12x real time) | 22.9 s | 0.9 GB |
| same | piano | Transkun v2, CPU | 307 + 15 pedal spans (same notes) | 31.3 s (7.7x) | 33.1 s | |
| same | bass / guitar / other | Basic Pitch, CPU | 40 / 98 / 450 | 1.5-1.7 s | 1.8-2.6 s | |
| "Is It Right?", 180.1 s | bass / guitar / other | Basic Pitch, CPU | 526 / 1069 / 123 | 1.3-1.4 s | 1.7-2.1 s (85-109x) | 0.5-0.76 GB |
| same | piano | (stem silent, -87 dBFS: no piano in the song) | 0 | | 0.2 s | |

MPS and CPU give the same notes (two note ends differ by 0.1 ms); MPS is 1.6-2x faster. On the
fixtures Transkun runs at 6-9x real time on MPS. Every run also spends ~2-3 s on start-up (imports,
loading the model, resampling, level analysis).
For comparison, separating these songs took the `separate` tool 155 s and (under heavy load) 21 min.

## Tests

```sh
. scripts/env.sh && cd backend/tools/notes
"$OVERTONE_ROOT/scripts/mlrun" uv run --project . pytest -q -m "not slow"   # ~10 s: units, CLI contract, schema
"$OVERTONE_ROOT/scripts/mlrun" uv run --project . pytest -q -m slow         # ~20 s: fixture accuracy floors, Transkun
"$OVERTONE_ROOT/scripts/mlrun" uv run --project . python -m overtone_notes.evaluate [--stems-dir DIR] [--json FILE] [--save-notes DIR]
cd "$OVERTONE_ROOT" && uv run --project backend python backend/tools/notes/tests/e2e_backend.py   # through the real job runner
```

pytest's temporary files go to `.cache/notes/pytest` (not the system temp folder). One CLI test validates
a result against `overtone.schema.NotesFile` in the backend's own environment (skipped when `uv` is
not on PATH). `tests/e2e_backend.py` (run in the backend's environment, not collected by pytest) imports
fixture A into a throwaway library under `.cache/notes/e2e`, runs `ingest`, puts the fixture's
ground-truth stems and beats in place, then runs the `notes` stage through the backend's own job runner
(`uv run` + `scripts/mlrun`, schema validation, commit) and checks that `score.json` holds every part.

## Known limitations

- **Accuracy on real songs is unmeasured.** The numbers above come from SoundFont-rendered fixtures with
  exact truth; the real songs in `data/test-songs` have no note-level truth, so their output was only
  checked by eye (piano roll over the stem's spectrogram) and for plausibility.
- **Separation bleed is transcribed.** Another instrument leaking into a stem (a guitar in the piano stem,
  a synth in the bass stem) comes out as that part's notes; the level gate only removes notes in
  near-silent passages. BS-RoFormer SW leaves absent instruments almost digitally silent (the waltz's
  guitar stem: -83 dBFS; "Is It Right?"'s piano stem: -87 dBFS), which the silence check catches.
- **Guitar:** dense strums lose weak top-string notes; distorted guitar is harder still. No string or
  fret information (the frontend's fingering engine makes the tab).
- **Bass** is strictly one note at a time: double stops and chords on the bass keep the more confident
  note. Onset refinement assumes an audible attack; slides and hammer-ons keep the model's onset (or
  join the previous note when the model's onset was weak).
- **Other** (pads, strings, organ): notes are found, but slow attacks start late (~200 ms on the
  fixture pad). Only a pad was measured; there is no fixture with leads or stabs in `other`. The
  pipeline does not currently transcribe `other` at all (`NOTE_PARTS` in `backend/overtone/tools.py`
  is piano, guitar, bass).
- **Transkun** velocities are relative within each 16 s segment; only the sustain pedal is reported (the
  soft pedal it also detects is dropped); its offsets are weaker on separated stems (see above).
- Basic Pitch runs on ONNX Runtime's CPU provider; Core ML was not needed (100x real time already).
