# Overtone tool: `rhythm`

Beats, downbeats and song sections (pipeline stage 2, `docs/spec.md` §3.1-3.3). An isolated uv
project; the job runner calls it as a subprocess and reads JSON Lines from stdout.

```sh
. scripts/env.sh
cd backend/tools/rhythm   # the job runner runs tools from their project folder
scripts=../../../scripts
$scripts/mlrun uv run --project . python -m overtone_rhythm setup    --out .cache/x [--quality best|fast]
$scripts/mlrun uv run --project . python -m overtone_rhythm beats    --out OUT --input audio.wav [--quality best|fast]
               uv run --project . python -m overtone_rhythm sections --out OUT --input audio.wav --beats OUT/beats.json
```

Common options: `--device auto|mps|cpu` (default `auto` = MPS when available; only the beat model
uses it), `--models-dir` (default `$OVERTONE_MODELS_DIR`). Input: anything libsndfile reads
(WAV, FLAC, OGG, MP3), else ffmpeg is used when installed.

## Output

`beats.json` (`BeatsFile`) and `sections.json` (`SectionsFile`) exactly as in
`backend/overtone/schema.py`; no extra fields (the contract rejects them):

```json
{"tool": {"name": "rhythm", "version": "0.1.0", "model": "Beat This! final0", "device": "mps", "elapsed_s": 3.3},
 "beats": [0.5287, 0.9902, 1.4595, ...], "downbeats": [0.9902, 2.4198, ...]}
{"tool": {"name": "rhythm", "version": "0.1.0", "model": "Laplacian segmentation", "device": "cpu", "elapsed_s": 1.9},
 "sections": [{"start": 0.0, "end": 12.418, "label": "A"}, {"start": 12.418, "end": 23.8409, "label": "A"},
              {"start": 23.8409, "end": 29.619, "label": "B"}]}
```

* Seconds from the start of the input, 0.1 ms resolution, strictly increasing.
* **`downbeats` is a subset of `beats`**, by construction: downbeats are stored as indices into
  the beat list and written as copies of those exact floats.
* Sections are contiguous, cover `[0, duration]` exactly, and start on bar lines (detected
  downbeats; where the model reported none, bar lines counted on from the neighbouring downbeats).
  Repeated material shares a letter (`A`, `B`, `A`, `C` ...); the score builder names them.
* Raw results, no grid: tempo, meter and pickup are derived by the score builder (spec §6). The
  tool logs them: `473 beats; 121 downbeats; median tempo 120.5 BPM; 4 beats per bar in 95% of bars`.

stdout is reserved for the protocol: at start-up file descriptor 1 is moved to stderr, so stray
output from PyTorch or C libraries cannot corrupt it. `setup` reports the checkpoint path in its
`result` event (recorded by `scripts/setup.sh` for `GET /system`).

## Models

| Checkpoint | Quality | File (`$OVERTONE_MODELS_DIR/rhythm/`) | Size | SHA-256 | Licence |
|---|---|---|---|---|---|
| Beat This! `final0` | `best` (default) | `beat_this-final0.ckpt` | 81,058,141 B | `8c328b45…eb8331` | MIT (code and weights) |
| Beat This! `small0` | `fast` | `beat_this-small0.ckpt` | 8,451,101 B | `6074be2c…dc7d47b` | MIT (code and weights) |

Foscarin, Schlüter & Widmer, "Beat This! Accurate beat tracking without DBN postprocessing",
ISMIR 2024, https://github.com/CPJKU/beat_this (PyPI `beat-this==1.1.0`). Checkpoints come from the
authors' JKU cloud share (`https://cloud.cp.jku.at/public.php/dav/files/7ik4RrBKTS273gp/<name>.ckpt`),
are pinned by size and SHA-256, downloaded via a `.part` file, and loaded from the local path, so
the `torch.hub` cache is never used. `beats` downloads a missing checkpoint itself and falls back
to the other size when offline; after `setup` everything works offline.

No non-commercial weights are used. Runtime dependencies: PyTorch (BSD-3-Clause, with bundled
Apache-2.0/MIT/BSD components), torchaudio (BSD-2-Clause), beat-this, einops,
rotary-embedding-torch (MIT), numpy, scipy, soundfile (BSD), python-soxr (LGPL-2.1-or-later,
used unmodified as a library). Test only: pytest, mir_eval (MIT).

## How it works

**Beats** (`overtone_rhythm/beats.py`). Beat This! turns a 22.05 kHz log-mel spectrogram (50
frames/s) into beat and downbeat logits, in 30 s chunks as in the reference code (one progress
event per chunk). Postprocessing follows the reference "minimal" method (local maxima within ±60 ms
with p > 0.5, plateaus merged), plus:

* parabolic sub-frame refinement of every peak (removes most of the 20 ms frame quantization; the
  median-interval tempo error on the fixtures drops from 0.8 % to 0.3-0.4 %);
* downbeats attached to the nearest beat (within max(0.1 s, half a beat)); a downbeat on the beat
  right after another downbeat (a one-beat bar) loses to the stronger one.

`auto` uses MPS: on this M4 a 4-minute song takes 1.8 s on MPS vs 5.6 s on the CPU (model only;
the first MPS run on a machine also compiles Metal kernels, ~3 s once). If MPS fails at runtime
the command retries on the CPU. `beats` checks only the checkpoint's size up front; if loading
fails, the SHA-256 is checked and a damaged file is reported as such ("run scripts/setup.sh"),
instead of being retried on the CPU as if the device were at fault.

Clips shorter than one second are zero-padded for the model (the centred spectrogram needs more
than 512 samples) and the frames past their end are dropped again, so a tiny clip simply has few
or no beats. Audio is read block by block and resampled as a stream (bit-identical to a one-shot
resample), so loading never holds the whole 44.1 kHz stereo file in memory.

**Sections** (`overtone_rhythm/sections.py`, `dsp.py`). Laplacian structural decomposition after
McFee & Ellis (ISMIR 2014), with the paper's graph and its parameters, read out per bar:

1. Beat-synchronous features: chroma from a multirate constant-Q transform (C1-B7, 36 bins/octave,
   tuning estimated to 1/3 semitone) and 13 MFCCs. Silent lead-in/tail units are left out.
2. Repetition graph: mutual k-NN (k = 1 + ceil(2 log2 n), no links within 3 beats) on chroma + MFCC
   with one step of time-delay embedding, diagonal majority filter (~2 bars), Gaussian weights.
   Sequence graph: Gaussian MFCC affinity between neighbours. Combined with the paper's mu balance.
3. Bottom eigenvectors of the normalised Laplacian (median-filtered), row-normalised and averaged
   per bar, for every level m = 2..8.
4. Structure-feature novelty (Serra et al. 2014) from the time-lag recurrence matrix, judged
   relative to its ±16-bar neighbourhood: it peaks where the repetition pattern changes, which is
   the only cue that separates two back-to-back copies of a section (verse, verse).
5. **Bar-level dynamic programming** picks the boundaries: per section, its spread in the spectral
   embedding (averaged over all levels, so no single level has to be chosen) minus the novelty at
   its start, plus a length prior (8 and 16 bars most likely, multiples of 4 next; 1-3-bar sections
   only cheap at the start and end).
6. Back-to-back copies inside one long section are split; sections whose beats are linked (≥ 40 %)
   to the aligned beats of another section in the repetition graph share a letter.

Long inputs: the graph costs O(n²) memory and the eigensolver O(n³) time in beats, so beat lists
longer than 2,400 are thinned to at most 2,400 units: every downbeat, plus inside each bar every
k-th beat counted from its bar line (the smallest k that fits), so bars stay exact and equal in
units. Beyond 2,400 bars (well over an hour) every g-th downbeat is kept and one analysis bar
spans g bars; without downbeats, every k-th beat. (The backend accepts songs up to 30 minutes.)

The paper's own level selection (k-means per m, then max label entropy among levels with sections
of ≥ 10 s) was implemented first and rejected: on the 19-bar waltz it never paired the two verses,
and on the 3-4 minute songs it picked 10 types and split bridges into 4-bar pieces.

## Accuracy and speed (measured 2026-11-12, M4)

| Input | Beat F (70 ms) | Downbeat F | Tempo (median) | Meter | Sections (boundaries within ±1 bar) |
|---|---|---|---|---|---|
| `fixtures/synth_pop` (96 BPM 4/4) | 0.983 (85/88, misses the 3 held beats at the end) | 1.000 | 96.29 (+0.30 %) | 4 (100 %) | A 0 · B 10.5 · C 30.5 · D 50.5: 3/3 found, 0 extra |
| `fixtures/synth_waltz` (126 BPM 3/4) | 1.000 | 1.000 | 125.44 (-0.44 %) | 3 (100 %) | A 0 · A 12.4 · B 23.8: 2/2 found, verses share "A" |

Same section results with the truth beats. Detected beats lag the MIDI onsets by +10-14 ms on
both fixtures (a model property; harmless for the 70 ms windows, not compensated).

| Real song | Beats (wall) | Sections (wall) | Result |
|---|---|---|---|
| Let It In, 241.6 s | 5.7 s | 2.3 s | 120.5 BPM, 473 beats, 4/4 (95 %); 17 sections, 7 letters, regular verse/chorus pattern |
| Feel (Stripped), 240.6 s | 3.4 s | 1.5 s | 75.3 BPM, 325 beats, 4/4 (73 %: loose pulse at 90-127 s); 12 sections |
| Is It Right?, 180.1 s | 3.2 s | 1.8 s | 135.4 BPM, 394 beats, 4/4 (97 %); 12 sections; the four choruses (lyrics at 43.3, 86.0, 142.9, 157.1 s) start sections at 42.9, 85.6, 142.5, 156.7 s, all labelled "D" |

Wall times include Python start-up and model loading. A 21-minute file: beats 11 s (1.2 GB peak
RSS), sections 4.5 s (1.5 GB); beat lists over 2,400 beats are thinned inside bars for sections.

## Tests

```sh
. scripts/env.sh
scripts/mlrun uv run --project backend/tools/rhythm pytest backend/tools/rhythm/tests -q
OVERTONE_RHYTHM_REAL=1 scripts/mlrun uv run --project backend/tools/rhythm pytest backend/tools/rhythm/tests/test_real_songs.py -s
```

Run the suite under `scripts/mlrun` (the beat model runs in subprocesses; never nest `mlrun`
inside a test). Model tests skip when the checkpoint is missing. Covered: postprocessing on
synthetic activations, CQT/chroma/MFCC on tones, grid filling and pickups, the DP, novelty,
repeat splitting and labels, the CLI protocol and exit codes, validation against the backend's own
strict validator, and the two fixtures end to end (mir_eval F-measures, tempo, meter, section
boundaries and labels).

## Notes for this machine

* librosa is not used: it requires numba, whose wheel uv cannot install on this exFAT volume
  (macOS writes a `._numba` AppleDouble file into the wheel's `.data/scripts`, failing uv's RECORD
  check). The CQT, chroma, MFCC and graph code are implemented with numpy/scipy.
* If `uv sync` ever fails with "Directory not empty" while removing a package, delete the
  AppleDouble files and retry: `find backend/tools/rhythm/.venv -name '._*' -type f -delete`.
