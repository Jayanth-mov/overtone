# Overtone: Project Spec

> **Living document.** Update it in the same change whenever behaviour, contracts, layout or scope change.
> Status table: §11. Decision log: §12. Research background: [`research-brief.md`](research-brief.md) (short) and [`research.md`](research.md) (full).
> "Overtone" is a working title; it is easy to rename.

---

## 1. Product

**One sentence:** drop in any song, and Overtone splits it into instruments, works out what is being played and sung, shows it as notation you can actually read (sheet music, chords + lyrics, guitar tabs) at the difficulty you choose, and then listens while you play or sing along and tells you how you did.

**Who it is for (v0.x):** one musician on their own Mac, using their own audio files. Personal, non-commercial build.

### 1.1 Principles
1. **One smart lead sheet per song.** Every model writes into one time-aligned score (§4.3). Models are replaceable behind it.
2. **Interpretations are deterministic transforms** of that score: level (easy/medium/full), instrument, transpose/capo. Switching is instant, in the browser, and explainable.
3. **Readable beats exhaustive.** A simple chart that is right is worth more than a detailed chart that is wrong. Show confidence; make fixes one click.
4. **Practice verifies expected notes.** The app owns the clock and knows what should sound when. It checks for that; it does not transcribe the player from scratch.
5. **Everything is local.** Audio never leaves the machine. No accounts, no cloud.
6. **Looks and feels like a pro audio tool.** Dark, dense, panel-based, keyboard-driven; inspired by the Adobe Audition workspace the user likes (§7.2), with our own name, icons and identity.

### 1.2 Scope of v0.1
- Import a song file (mp3, wav, flac, m4a, aiff, ogg).
- Automatic pipeline: stems → beats/bars/tempo → sections → chords + key → vocal melody → lyrics → instrument notes → smart lead sheet.
- Editor: waveform, spectrogram, multitrack stems with mute/solo/volume, chord/section/beat lanes, markers, levels, selection, loop.
- Playback: speed 50–150 % without pitch change, transpose ±12 semitones, metronome click on detected beats, melody guide tone.
- Sheet view: lead sheet (melody + chords + lyrics), guitar tab, piano arrangements at three levels, synced cursor, click-to-seek.
- Chords & lyrics chart with guitar chord diagrams, capo suggestion, transpose.
- Practice: singing (pitch lane + scoring), piano with a MIDI keyboard, guitar chords by microphone.
- Quick fixes: halve/double tempo, shift the downbeat, change key, edit a chord, edit a lyric word.
- Export: MIDI, MusicXML, ChordPro text.

### 1.3 Not in v0.1
Accounts, cloud, sharing, mobile, YouTube/streaming input, drum notation, full notation editor, multi-meter songs, AI piano covers (Etude), commercial licensing clean-up (see research brief §6).

---

## 2. Architecture

```
┌──────────────────────────── Chrome (localhost) ────────────────────────────┐
│ React + TypeScript UI                                                      │
│  panels (dock layout) · audio engine (Web Audio + time-stretch worklet)    │
│  interpretation engine (score → arrangement → alphaTex) · practice engine  │
└───────────────▲──────────────────────────────────────▲─────────────────────┘
                │ REST + SSE (JSON, WAV, PNG)           │ static files
┌───────────────┴──────────────────────────────────────┴─────────────────────┐
│ backend/overtone  (FastAPI, light Python env)                              │
│  library (data/songs/…) · job runner · media (ffmpeg, peaks, spectrogram)  │
│  score builder (quantize → smart lead sheet) · exports                     │
└───────────────┬────────────────────────────────────────────────────────────┘
                │ subprocess, JSON-lines progress on stdout
┌───────────────▼────────────────────────────────────────────────────────────┐
│ backend/tools/*  (one isolated uv project + venv per tool)                 │
│  separate · rhythm · harmony · vocals · notes   (PyTorch-MPS/ONNX/MLX)     │
└────────────────────────────────────────────────────────────────────────────┘
```

Why isolated tool environments: ML packages pin conflicting dependencies, a crashed model must not take the server down, and memory is released when each tool exits.

### 2.1 Repository layout
```
CLAUDE.md  README.md  run.sh
docs/        spec.md · research-brief.md · research.md · research-data/
scripts/     env.sh (source first) · mlrun (one-model-at-a-time lock) · setup.sh · dev.sh · clean-appledouble.sh
backend/
  pyproject.toml        core service env
  overtone/             schema.py (data contract) · api/ · library.py · jobs.py · media.py · score/
  tests/
  tools/<tool>/         pyproject.toml · overtone_<tool>/ · tests/ · README.md
  third_party/          vendored model code (never name a tracked folder `vendor/`; it is git-ignored)
frontend/
  src/ theme/ ui/ shell/ panels/ audio/ score/ practice/ api/ state/
  tests/ e2e/
desktop/                Mac app (Electron): main.js · preload.js · splash.html · build/ (icon, Info.plist extras) · build-mac.sh
fixtures/               small test audio + ground truth (tracked)
data/                   song library and pipeline output (git-ignored)
models/                 model weights (git-ignored)
.cache/  .tools/        caches and project-local uv (git-ignored)
```

### 2.2 Environment rules (this machine)
- **Always `. scripts/env.sh` first.** It keeps every cache, environment and model download on this SSD. The internal disk has ~14 GB free.
- **Quote every path.** The project path contains a space.
- The SSD is exFAT: no hardlinks, and each small file occupies 1 MB. Keep environments few and do not create needless small files.
- **One heavy model at a time:** wrap manual ML runs in `scripts/mlrun …`. The job runner runs stages strictly one after another. Steps that load no model (`rhythm sections`, `harmony key`) run without the lock; every other tool command, `setup` included, takes it. Tests that run models are launched under `scripts/mlrun` and must never call it themselves (lockf would deadlock).
- **AppleDouble files:** macOS writes a `._*` companion for many files it creates on exFAT, and each costs 1 MB. Tool syncs delete them inside the tool's `.venv` before `uv sync` and retry once on "RECORD file doesn't match wheel contents" / "Directory not empty". `scripts/clean-appledouble.sh [-n] [DIR…]` removes them on demand (it freed ~61 GB on 2026-11-13). Test runners ignore `._*` files (pytest `collect_ignore_glob`, Vitest/Playwright/tsc excludes, ruff `extend-exclude`).
- `OVERTONE_MODELS_DIR` and `OVERTONE_DATA_DIR` may be set before sourcing `env.sh`; `HF_HOME`/`TORCH_HOME` always follow the models folder (the backend forces this for tool subprocesses too).
- **PyTorch 2.15 on MPS:** `nn.Conv1d` silently returns wrong values for inputs of 65,536 samples or more. Workaround: `backend/tools/separate/overtone_separate/mps_fixes.py` (`patch_long_conv1d`). Any tool running long 1-D convolutions on MPS must be compared against CPU once.
- Python environments: `uv` projects (Python 3.12 unless a tool needs otherwise). Run things as `uv run --project <dir> python -m <module>`; do not rely on console-script shebangs.
- Node 22 + npm. Chrome is the target browser (Web MIDI).
- Ports: backend `127.0.0.1:8765`; Vite dev server `5173` proxying `/api` to the backend.
- Do not touch the leftovers from the earlier prototype: `.venv-ml/`, `.venv-desktop/`, `.cache/ml`, `.cache/desktop`, `.cache/tmp`.

---

## 3. Pipeline

### 3.1 Stages
| # | Stage | Runs | Input | Output (under `data/songs/<id>/`) |
|---|---|---|---|---|
| 1 | `ingest` | core | uploaded file | `audio.wav` (44.1 kHz, stereo, 16-bit; the canonical timeline), `peaks/mix.json`, `spectrogram/mix/` |
| 2 | `rhythm` | tool `rhythm` | `audio.wav` | `analysis/beats.json`, `analysis/sections.json` |
| 3 | `separate` | tool `separate` | `audio.wav` | `stems/<stem>.wav`, `stems/separation.json`, `peaks/<stem>.json` |
| 4 | `harmony` | tool `harmony` | `audio.wav` (+ stems, beats) | `analysis/chords.json`, `analysis/key.json` |
| 5 | `melody` | tool `vocals` | `stems/vocals.wav` | `analysis/melody.json` |
| 6 | `lyrics` | tool `vocals` | `stems/vocals.wav` (+ mix) | `analysis/lyrics.json` |
| 7 | `notes` | tool `notes` | `stems/{piano,guitar,bass}.wav` | `analysis/notes.<part>.json` |
| 8 | `score` | core | everything above | `score.json` |

- Stages run in this order, one at a time. A failed stage is marked `error`; later stages that do not depend on it still run.
- `score` is rebuilt after every analysis stage, so the UI fills in progressively (grid first, then chords, then melody…).
- Stages are idempotent and cached: a stage is skipped when its outputs exist, unless forced.
- **Cascade:** when a stage produces new or changed results (compared by content: separation model + tool version + stem set, or the beat grid), the stages computed from them re-run (forced) in the same job: `separate` → harmony, melody, lyrics, notes; `rhythm` → harmony. Within a stage, `sections` re-runs with `beats` and `key` with `chords`. A re-run that gives the same result does not ripple further. Stage messages say why ("Queued: the stems changed").
- Cancelling a cascaded re-run keeps older results as `done`, with a message that they predate the current stems/grid; the user re-runs them.
- Tools write into a staging folder (`--out`), the runner validates the files against `schema.py`, then moves them into place. A tool still running 60 s after its `result` event is stopped and its validated results kept.
- The queue is mirrored to `data/queue.json` and resumes after a restart; a stage interrupted by a crash is marked Interrupted. `models/.overtone-setup.json` records verified weights (written by `scripts/setup.sh`).
- Separation counts as done when `separation.json` is valid and its stems exist; missing stem peaks are regenerated, not re-separated.
- Canonical stem names: `vocals`, `drums`, `bass`, `guitar`, `piano`, `other`. A 4-stem model yields `vocals, drums, bass, other`.

### 3.2 Tool command-line contract
```
uv run --project backend/tools/<tool> python -m overtone_<tool> <command> --out <dir> [options]
```
- **stdout is JSON Lines only**, one event per line, flushed:
  - `{"event":"progress","progress":0.42,"message":"Separating (chunk 12/28)"}`
  - `{"event":"log","level":"info","message":"…"}`
  - `{"event":"result","files":["…/beats.json"]}`: last line on success, exit code 0
  - `{"event":"error","message":"…"}`: then a non-zero exit code
- stderr is free-form and is saved to `logs/<stage>.log`.
- Common options: `--device auto|mps|cpu` (default `auto`), `--models-dir` (default `$OVERTONE_MODELS_DIR`).
- All times are **seconds from the start of `audio.wav`**. Tools output raw model results; they do not quantize to the musical grid.
- Every result file carries `"tool": {"name", "version", "model", "device", "elapsed_s"}`.
- Tools must work offline once their models are downloaded, and must download models into `models/`.

| Tool · command | Key options | Result file |
|---|---|---|
| `<any tool> setup` | `[--quality fast\|best\|all]` | downloads and verifies the tool's model weights into `models/`; emits progress; idempotent; the `result` event lists the real weight files |
| `separate separate` | `--input audio.wav --quality fast\|best [--model --precision --overlap --no-download]` | `separation.json` + `<stem>.wav` (44.1 kHz stereo PCM16, **exactly the input's sample count**); exit codes 0 ok, 2 usage, 3 input, 4 weights, 5 device, 6 output |
| `rhythm beats` | `--input audio.wav [--quality best\|fast]` | `beats.json` |
| `rhythm sections` | `--input audio.wav --beats beats.json` | `sections.json` (CPU only, no ML lock) |
| `harmony chords` | `--input audio.wav [--stems-dir stems] [--beats beats.json] [--model ismir2019\|btc] [--source auto\|mix\|stems\|both]` | `chords.json` |
| `harmony key` | `--input audio.wav [--chords chords.json]` | `key.json` |
| `vocals melody` | `--input stems/vocals.wav` | `melody.json` |
| `vocals lyrics` | `--input stems/vocals.wav [--mix audio.wav] [--language en]` | `lyrics.json` |
| `notes transcribe` | `--input stems/<part>.wav --part piano\|guitar\|bass\|other` | `notes.<part>.json` |

### 3.3 Models (personal build)
| Stage | Default | Alternative | Notes |
|---|---|---|---|
| separate | `best`: BS-RoFormer SW 6-stem (own MSST-style inference, vendored model code; weights from HF `enerjazzer/BS-ROFO-SW-Fixed`, float16 on MPS with a float32 recompute on overflow) | `fast`: Demucs htdemucs (4 stems); optional htdemucs_6s, htdemucs_ft | guitar/piano stems are hints, not clean audio; ~3.5 min (best) / ~40 s (fast) for a 4-min song |
| rhythm | Beat This! final0 (`fast`: small0) | — | sections: Laplacian segmentation (McFee & Ellis 2014) + structure-feature novelty, bar-level DP with a phrase-length prior; DSP reimplemented in numpy/scipy (no librosa) |
| harmony | ISMIR2019 large-vocabulary (5-model ensemble), beat-synchronous Viterbi | BTC large-vocab (`--model btc`) | input = full mix (stems were not better); key = CQT-HPSS chroma vs Krumhansl-Kessler/Temperley/Albrecht-Shanahan profiles + chord-likelihood evidence |
| melody | SwiftF0 + our own note segmenter v2 (pitch Viterbi, onset refinement from level valleys, portamento and release handling) | — | fixture note F1 1.00 / 0.98 |
| lyrics | Whisper large-v3-turbo on MLX (pinned revision a4aaeec), word timestamps; vocals stem + accompaniment at −12 dB; transcribed only where the vocals stem is active | — | WER ≈ 6.5–8.5 % on three CC songs |
| notes | piano: Transkun v2 (MPS, CPU fallback) · guitar/bass: Basic Pitch ONNX on CPU with per-part clean-up | — | bass monophonic and octave-checked; onsets/releases refined from the stem |
| (experimental) | SheetSage2 as a second opinion for melody/chords | — | non-commercial weights; not integrated |

**Licence flags (personal, non-commercial build):**
- 🔴 BS-RoFormer SW weights: licence unknown (possibly CC BY-NC-SA 4.0); US patent 12,542,148 covers band-split RoFormers.
- 🟡 Demucs weights: no explicit licence; treat as non-commercial.
- 🟡 Transkun v2: MIT code and weights, trained on MAESTRO (CC BY-NC-SA 4.0). Basic Pitch: Apache-2.0, partly non-commercial training data.
- 🟢 Beat This! (MIT), ISMIR2019 / BTC chord models (MIT), SwiftF0 (MIT), Whisper large-v3-turbo MLX (MIT).

See research brief §3. Anything 🔴/🟡 must be replaced before any commercial release.

---

## 4. Data model

The source of truth is `backend/overtone/schema.py` (pydantic). `frontend/src/score/types.ts` mirrors it. Change both together, and this section with them.

### 4.1 Song record (`song.json`)
```ts
type StageName = 'ingest'|'rhythm'|'separate'|'harmony'|'melody'|'lyrics'|'notes'|'score'
type StageStatus = 'pending'|'running'|'done'|'error'|'skipped'

interface Song {
  id: string                 // url-safe slug + short hash
  title: string
  artist: string | null
  filename: string           // original file name
  created_at: string         // ISO 8601
  duration_s: number
  sample_rate: number        // of audio.wav (44100)
  channels: number           // of the original file
  size_bytes: number         // of the original file
  status: 'queued'|'processing'|'ready'|'error'
  stages: Record<StageName, StageState>
  stems: string[]            // available stem names, in canonical order
  has_score: boolean
  options: { quality: 'fast'|'best'; language: string | null }
  overrides: ScoreOverrides  // user quick-fixes applied when the score is built
}
interface StageState {
  status: StageStatus
  progress: number           // 0..1
  message: string | null
  started_at: string | null
  finished_at: string | null
  error: string | null
  model: string | null
}
interface ScoreOverrides {
  tempo_multiplier: 0.5 | 1 | 2      // fix half/double-tempo detection
  downbeat_shift: number             // rotate which beat is "1" (0..numerator-1)
  beats_per_bar: number | null       // force the meter numerator
  key: { tonic: string; mode: 'major'|'minor' } | null
  chord_edits: { tick: number; symbol: string }[]      // replace the chord starting at tick
  lyric_edits: { note_tick: number; text: string }[]   // replace the syllable on that melody note
}
```

### 4.2 Tool outputs (`analysis/*.json`)
```ts
interface ToolInfo { name: string; version: string; model: string; device: string; elapsed_s: number }

interface BeatsFile    { tool: ToolInfo; beats: number[]; downbeats: number[] }          // downbeats ⊂ beats
interface SectionsFile { tool: ToolInfo; sections: { start: number; end: number; label: string }[] }
interface ChordsFile   { tool: ToolInfo; chords: { start: number; end: number; label: string; confidence: number }[] }
                         // label: Harte syntax, e.g. "C:maj", "A:min7", "G:7/3", "N" (no chord)
interface KeyFile      { tool: ToolInfo; tonic: string; mode: 'major'|'minor'; confidence: number;
                         alternatives: { tonic: string; mode: 'major'|'minor'; score: number }[] }
interface MelodyFile   { tool: ToolInfo;
                         f0: { hop_s: number; t0_s: number; hz: number[]; confidence: number[] },   // hz = 0 where unvoiced
                         notes: { start: number; end: number; midi: number; pitch: number; confidence: number }[] }
                         // midi: rounded; pitch: fractional MIDI (median of the note)
interface LyricsFile   { tool: ToolInfo; language: string;
                         segments: { start: number; end: number; text: string;
                                     words: { start: number; end: number; text: string; confidence: number }[] }[] }
interface NotesFile    { tool: ToolInfo; part: string;
                         notes: { start: number; end: number; midi: number; velocity: number }[];
                         pedal: { start: number; end: number }[] }
interface SeparationFile { tool: ToolInfo; stems: Record<string, string>; sample_rate: number; num_samples: number }
```

### 4.3 The smart lead sheet (`score.json`)
Musical time is in **ticks**, 480 per quarter note (`ppq`), counted from the start of bar 0. Every event also keeps the **seconds as performed**, which practice mode uses.

```ts
interface Score {
  version: 1
  song_id: string
  title: string
  duration_s: number
  ppq: 480
  time_signature: { numerator: number; denominator: number }   // one meter per song in v1
  tempo_bpm: number                                            // median, for display
  key: { tonic: string; mode: 'major'|'minor'; fifths: number; confidence: number }  // fifths: -7..7
  bars: Bar[]
  sections: Section[]
  chords: ChordEvent[]
  melody: MelodyNote[]
  lyrics: LyricLine[]
  parts: Record<string, PartNote[]>      // 'piano' | 'guitar' | 'bass' | 'other'
  sources: Record<string, string>        // stage -> model name
  warnings: string[]                     // human-readable notes about low-confidence results
}
interface Bar {
  index: number          // 0-based; shown to the user as index + 1 (a pickup bar is shown as "0")
  tick: number           // absolute start tick
  ticks: number          // length; a pickup bar is shorter than a full bar
  start_s: number
  end_s: number
  beats_s: number[]      // time of each beat in the bar; the tempo map
  pickup: boolean
}
interface Section { label: string; start_bar: number; end_bar: number /* exclusive */; start_s: number; end_s: number }
interface ChordEvent {
  tick: number; dur: number             // snapped to beats (half-beats allowed)
  start_s: number; end_s: number
  symbol: string                        // display form: "Am7", "G/B", "N.C."
  root: string | null                   // spelled for the key: "A", "F#", "Bb"
  quality: string                       // maj min dim aug sus2 sus4 7 maj7 min7 hdim7 dim7 6 min6 9 maj9 min9 …
  bass: string | null                   // slash-chord bass note
  simple: string                        // triad-level symbol: "Am"
  confidence: number
}
interface MelodyNote {
  tick: number; dur: number             // quantized
  midi: number
  start_s: number; end_s: number        // as sung
  cents: number                         // average deviation from the note's centre
  lyric: string | null                  // syllable; trailing "-" = word continues; "_" = held (melisma)
  confidence: number
}
interface LyricLine {
  start_s: number; end_s: number; text: string
  words: { text: string; start_s: number; end_s: number; tick: number; confidence: number }[]
}
interface PartNote { tick: number; dur: number; midi: number; velocity: number; start_s: number; end_s: number }
```

Rules the score builder guarantees:
- `bars` cover the song without gaps. `bars[i].tick + bars[i].ticks == bars[i+1].tick`.
- Seconds ↔ ticks is piecewise linear between consecutive beats (`beats_s`). Both the backend and the frontend implement `tickToSeconds` / `secondsToTick` from `bars` alone.
- Quantization grid: 16th notes (120 ticks) by default; 8th-note triplets (160 ticks) only where they fit clearly better.
- Notes in one voice (melody, bass) never overlap after quantization. Minimum duration is one grid step.
- Chord symbols are spelled to fit the key (F# vs Gb).

---

## 5. Backend API (`/api`)

| Method · path | Purpose |
|---|---|
| `GET /health` | `{ok, version}` |
| `GET /songs` | list of `Song` |
| `POST /songs` | multipart `file`, optional `quality`, `language` → `Song`; queues the pipeline |
| `GET /songs/{id}` · `PATCH /songs/{id}` · `DELETE /songs/{id}` | read · rename/change options/overrides · delete |
| `POST /songs/{id}/process` | `{stages?: StageName[], force?: boolean}` → re-run |
| `POST /songs/{id}/cancel` | stop the running job |
| `GET /events` | Server-Sent Events: `{type:"song", song}` and `{type:"stage", song_id, stage, state}` |
| `GET /songs/{id}/audio/mix` · `/audio/stems/{stem}` | WAV, HTTP Range supported |
| `GET /songs/{id}/peaks/{name}` | `{sample_rate, samples_per_bin, channels, length, data}`; `data` = base64 int8 min/max pairs per bin per channel |
| `GET /songs/{id}/spectrogram/{name}` | `{px_per_second, tile_width, height, f_min, f_max, scale, tiles}` |
| `GET /songs/{id}/spectrogram/{name}/{i}.png` | tile image |
| `GET /songs/{id}/score` | `Score` |
| `GET /songs/{id}/analysis/{name}` | raw tool output (`beats`, `chords`, `key`, `sections`, `melody`, `lyrics`, `notes.piano`…) |
| `GET /songs/{id}/export/{format}` | `midi`, `musicxml`, `chordpro`; sends `Content-Disposition`. ChordPro also takes `?transpose=-12…12&capo=0…12&simple=true` (422 on other formats) |
| `GET /system` | disk space, model status, tool availability |

`name` is `mix` or a stem name. In production the backend also serves `frontend/dist` at `/`.

Details:
- `PATCH /songs/{id}` takes a **partial** `overrides` (`ScoreOverridesPatch`; unknown fields rejected) and merges it. With a title or overrides it rebuilds `score.json` before replying, so clients send no `/process` afterwards. When `tempo_multiplier`, `downbeat_shift` or `beats_per_bar` change, saved `chord_edits`/`lyric_edits` are remapped tick → seconds (saved score) → tick (new grid); without a saved score they are cleared; a concurrent edit gets 409.
- SSE sends a snapshot of every song on connect and `{type:"deleted", song_id}` on delete.
- Audio supports `HEAD` and Range; a Range header with an unknown unit or bad syntax is ignored (200); unsatisfiable ranges get 416.
- Mix peaks and spectrogram return 404 until `ingest` is done.
- Peaks: int8 = round-outward(sample × 128), clipped. Spectrogram: mono mix, 100 px/s, 2048 × 512 magma PNG tiles, log frequency axis with `f_max` at the top, −100 to −10 dBFS with gamma 1.6, the last tile padded to full width; tile URLs may carry `?v=<finished_at>`.

---

## 6. Score builder (backend/overtone/score)
1. **Grid.** From `beats.json`: clean the beat list, apply `tempo_multiplier`, choose the meter (most common beats-per-bar unless overridden), apply `downbeat_shift`, extend the grid to cover the whole file, and build `bars`.
2. **Key.** Start from `key.json`; cross-check with chord and melody pitch-class histograms; apply the override. Derive `fifths`.
3. **Chords.** Parse Harte labels → root/quality/bass; snap boundaries to beats (half-beats only when clearly needed); merge repeats; drop sub-beat blips; spell by key; compute `simple`.
4. **Melody.** Snap note onsets/offsets to the grid using the tempo map; resolve overlaps; merge repeated fragments of one sung note; drop notes shorter than the minimum or below the confidence floor; fix octave jumps that the key and neighbours contradict.
5. **Lyrics.** Group words into lines; attach each word to the melody note(s) it overlaps; split multi-note words into syllables with "-" and "_" continuation marks. A phrase break is a new ASR segment or a pause ≥ 0.3 s. A line may open with a pickup (≤ 4 words up to 2 beats before its section's first bar); a phrase's last words landing ≤ 2 beats after a section start stay with the previous line. When two or more words start inside one melody note the note is split at the later words' starts (each piece ≥ a 16th; a word starting in the note's last 0.15 s doesn't count). Line text for zh, yue, ja, th, lo, my, km, bo is joined without spaces. Whisper word starts run ~110 ms early; the builder calibrates the offset.
6. **Parts.** Quantize piano/guitar/bass notes; bass is reduced to one note at a time.
7. **Sections.** Snap to bar lines; label (Intro, Verse, Chorus… when repetition and lyrics support it; otherwise A, B, C). The chorus is the repeated sung cluster with the highest occurrences × lyric repetition; consecutive sections with the same *inferred* name merge, so `score.sections` can be fewer than `sections.json`.
8. **Warnings.** Record anything shaky (low beat confidence, ambiguous key, few vocal notes found…).

Grid notes: leading silence is pre-roll and beats before the first downbeat form a pickup bar, so `bars[0].start_s` may be after 0 s (or slightly before 0 s when a pickup is recovered before the first detected beat). `tempo_bpm` is in denominator beats (eighths in 6/8). Melody and parts may use 160-tick 8th-triplet positions. N.C. is a `ChordEvent` with quality `N` and null root/bass. Chord roots use B#/E#/Cb/Fb only where the key's own scale has them. `chord_edits` snap to the nearest half beat.

Exports are built from the score: Standard MIDI File (melody, chords, parts, tempo map), MusicXML lead sheet, ChordPro. MIDI time = audio time: when bar 0 starts after 0 s, whole lead-in bars are put in front. ChordPro places a lyric line in the section holding most of its words.

---

## 7. Frontend

Stack: React + TypeScript + Vite, zustand for state, a dock-layout library for panels, alphaTab for notation/tab, Web Audio + Signalsmith Stretch for playback, pitchy for live pitch, tonal for chord maths, svguitar + chords-db for chord diagrams, lucide for icons, Vitest + Playwright (using installed Chrome) for tests.

### 7.1 Layout
```
┌ Menu bar: Overtone · File Edit View Transport Window Help ───────────────────────────────┐
│ Toolbar: [Waveform][Multitrack] · tools · ········ Workspaces: Default | Arrange | Practice · search │
├───────────────┬──────────────────────────────────────────────────┬──────────────────────┤
│ Files         │ Editor: <song> | Mixer | Sheet | Chords & Lyrics | Practice               │ Interpretation       │
│───────────────│  overview navigator                              │  what do you want    │
│ Properties |  │  time ruler (time or bars:beats)                 │  to play?            │
│ Markers |     │  sections / chords / beats lanes                 │  [Voice][Piano]      │
│ Playback FX   │  waveform (L/R) + spectral display               │  [Guitar][Bass]      │
│───────────────│     or multitrack stems                          │  level · key · capo  │
│ History       │  timecode · transport · zoom                     │                      │
├───────────────┴──────────────────────────────────┬───────────────┴──────────────────────┤
│ Levels                                           │ Selection / View                      │
├──────────────────────────────────────────────────┴──────────────────────────────────────┤
│ Status bar: state · sample rate • bit depth • channels · size · duration · free space    │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```
Panels are dockable, tabbed and resizable; layouts are saved per workspace.

| Panel | Purpose |
|---|---|
| Files | song library: name, status, duration, sample rate, channels; import by button or drag-and-drop |
| History | pipeline steps for the selected song with progress, timing, model used; re-run a step |
| Properties | title, tempo, key, meter, duration, models; quick fixes (½×/2× tempo, shift downbeat, key) |
| Markers | sections and chords as a list; click to seek |
| Playback FX | speed, transpose, metronome, guide tone, count-in |
| Editor | waveform + spectral view of the mix, or multitrack stems; lanes; transport strip |
| Mixer | one channel strip per stem: fader, meter, mute, solo |
| Sheet | notation/tab for the current interpretation, with a cursor that follows playback |
| Chords & Lyrics | chord chart over lyrics, chord diagrams, auto-scroll |
| Practice | sing lane, piano-roll for MIDI keyboards, guitar chord checker; scores |
| Interpretation | instrument, level, transpose, capo, vocal range |
| Levels · Selection/View | output meter; selection and view start/end/duration |

### 7.2 Visual language
Inspired by the Audition workspace; our own name, logo and icons.
- Near-black gutters between dark-grey panels; small tab labels with a panel menu glyph; a blue outline/underline on the focused panel.
- 12 px system font, tabular numerals; large blue timecode.
- Flat controls with 2 px radius; toggles light up (mute green, solo yellow, record red, active tool blue).
- Editor: green waveform on near-black, magma-coloured spectrogram, red playhead with a handle in the ruler, pale selection highlight, dB and Hz scales on the right edge.
- Stem colours: vocals purple, drums amber, bass teal, guitar pink, piano blue, other green.
- Meters: green → yellow → red, with peak hold.

Tokens live in `frontend/src/theme/tokens.css`. Components never hard-code colours.

### 7.3 Audio engine
- Loads the mix, and the stems once separation is done. In stems mode the audible signal is the sum of the stems through per-stem gain/mute/solo.
- **Owns the clock.** `getTime()` returns the song position in seconds, compensated for stretch and output latency. Everything else (playhead, sheet cursor, practice) reads it.
- Speed 0.5–1.5× with pitch preserved; transpose ±12 semitones; loop a selection; seek; sample-aligned stems.
- Metronome (clicks on the beat grid, accented downbeats), melody guide tone, count-in.
- Output metering for the Levels panel and per-stem meters for the mixer (post-fader, pre-mute; meters only read while on screen).
- Implementation: one multichannel Signalsmith stretcher for all stems plus one for the mix (120 ms block, 30 ms hop, 150 ms latency), bypassed at 1× / 0 st with 20 ms crossfades; a timeline-segment clock built on `getOutputTimestamp`.
- `getRenderedTime()` (optional) gives the position being rendered now, which is where `pause()` holds; `getTime()` therefore steps forward by ~latency × speed on pause. Practice wait mode pauses on the rendered position.
- Loop rules: play from before an enabled loop pre-rolls into it; from past its end it starts at the loop start; a seek past the end plays on; looping without a range loops the whole song.
- A seek made while a song is decoding is kept. A sounding guide note carries across speed/transpose/loop/source changes (seeks re-attack).

### 7.4 Keyboard
Space play/stop · Home/End · ←/→ nudge · `=`/`+`/numpad `+` and `-` zoom · `\` zoom out full · L loop · Shift+D spectral display (off → split → only) · ⌘I import · 1–5 switch editor tabs · ⌘, preferences · ⌘K command palette · `?` keyboard shortcuts · `` ` `` maximize panel group.
Transport: `[` / `]` speed · ⌥↑/⌥↓ playback transpose · K metronome · G guide. Notation: ⌥⇧↑/⌥⇧↓ transpose notation · Shift+L cycle level. Practice: ⇧P start/stop.
All actions are `Command`s in `src/shell/commands.ts` (menus, toolbar, shortcuts and the command palette share them). Commands may have alias shortcuts; a test asserts no key combination maps to two commands. A focused slider or radio keeps its arrow/Home/End/Page keys. "M add marker" is not implemented (no marker field in the data model; see backlog).

### 7.5 Frontend contracts and module ownership
| Contract file | Purpose | Owner |
|---|---|---|
| `src/score/types.ts` | mirror of `schema.py` | shared (change with the backend) |
| `src/score/timemap.ts` | ticks ↔ seconds from `bars` | shared |
| `src/api/client.ts` | typed REST + SSE client | shared |
| `src/audio/types.ts` · `engine.ts` · `hooks.ts` | audio engine interface, singleton, React hooks (`useEngineState`, `subscribeFrame`, `usePlayheadTime`) | audio |
| `src/score/interpret/*` | `arrange(score, settings) → Arrangement`, `toAlphaTex()` | sheet |
| `src/state/library.ts` · `ui.ts` | song library, selection, engine loading · app chrome | shell |
| `src/state/view.ts` | editor view, selection, display modes | editor |
| `src/state/interpretation.ts` | instrument, level, transpose, capo, range | sheet |
| `src/score/interpret/useArrangement.ts` | shared `useArrangement` / `getArrangement` | sheet |
| `src/editor/viewSync.ts` | `installViewSync()`: useView follows the selected song (installed at startup) | editor |
| `src/shell/commands.ts` · `notify.ts` | command registry + shortcuts · toasts | shell |
| `src/panels/registry.ts` | panel table (lazy-loaded, one folder per panel) | shell |

Dev/test hook: `window.__overtone` exposes `engine`, `useLibrary`, `useView`, `useInterpretation`, `useUi` so Playwright scripts can inject a song and score without a backend.

---

## 8. Interpretation engine (frontend/src/score)
Input: `Score` + settings `{instrument, level, transpose, capo, range}`. Output: an arrangement (tracks of bars of beats) and its alphaTex.

| Instrument | Easy | Medium | Full |
|---|---|---|---|
| Voice | melody in the singer's range, 8th-note grid, lyrics, simple chords | 16th grid, all chords | as transcribed |
| Piano | melody in the right hand, chord roots in the left | melody + broken/blocked triads in closest inversion | transcribed piano part when available, else melody + fuller voicings |
| Guitar | simple open chords with automatic capo, strum slashes, chord diagrams | all chords incl. barre and 7ths + melody tab | transcribed guitar part as tab when available |
| Bass | roots on chord changes | roots + fifths following the kick pattern | transcribed bass part as tab |

- **Bar writer:** splits notes at bar lines and beat boundaries with ties, fills gaps with rests, and every bar adds up to the meter exactly.
- **Transpose:** shifts notes, chords and key signature. **Capo:** search frets 0–7 for the easiest chord shapes, weighted by how long each chord lasts.
- **Vocal range:** choose the transposition that fits the melody into the selected range.
- **Tab fingering:** lowest-cost path over string/fret candidates (hand position, stretch, open strings).
- Levels are defined by checkable limits (notes per beat, simultaneous notes, span, max fret) and each arrangement is validated against them. Limits are checked against the meter's felt pulse (`levelLimits(level, meter?)`).
- "Fit to my range" picks, in order: fewest semitones outside the range, then the smallest key change, then the most centred melody.
- Tab frets are capo-relative. `ArrNote.confidence?` carries melody confidence (practice uses it to skip unsure notes).
- Sheet and Chords & Lyrics follow seeks as well as playback; the Sheet redraws when its tab is shown. Chords & Lyrics places a lyric line in the section holding most of its words. A line that opens without a chord change shows the chord still sounding, dimmed, over its first word (`LyricRow.carry`; N.C. is never restated). A client-side "ChordPro as shown" export matches the chart's transpose/capo.
- alphaTab renders with its scroll mode off (our panels scroll themselves); its "alphaTab.net" credit must stay (MPL-2.0).

---

## 9. Practice mode (frontend/src/practice)
- **Sing:** scrolling pitch lane with the target melody and lyrics; live pitch trace; a note counts as hit when enough of its duration is within tolerance, octave-folded. Tolerance presets: easy ±100 cents, normal ±50, strict ±25. Vocals stem is muted or lowered.
- **Piano (MIDI keyboard):** piano-roll lane; note-on within ±70 ms good, ±40 ms perfect, after latency compensation; wrong and missed notes marked. Wait mode pauses until the right note is played.
- **Guitar chords (microphone):** upcoming chord strip with diagrams; a chord passes when ≥60 % of its tones are present and no strong foreign tone is.
- **Setup:** input device picker, level check, headphones reminder, latency calibration (auto + manual offset). Browser echo cancellation, noise suppression and auto gain are off.
- **Results:** per-note and per-section accuracy, overall score, best score stored per song and mode.
- Details settled in the build: practice mode = the Interpretation instrument; minus-one (lower that part's stem) in all modes; takes can be restricted to a loop; a sung note already under way is judged only if ≥ 75 % of it is ahead; reaching the next pitch up to 150 ms early counts as an early entry; piano misses are declared 50 ms after the good window closes (MIDI dispatch delay); wait mode ignores re-strikes and other-hand keys, and pressing play skips the chord; a key-mismatch notice shows when the notation is transposed but playback isn't. Latency model and trims: see `src/practice/README.md`.

---

## 10. Quality bar
- Backend: `pytest` green; tool outputs validate against `schema.py`; the synthetic ground-truth fixture reproduces its tempo, chords and melody within stated tolerances.
- Frontend: `tsc` clean, Vitest green, Playwright smoke test (import → process → play → sheet renders).
- A full run on a real 3–4 minute song completes on this Mac without the system swapping.
- Every bar of generated notation adds up to its meter.

---

## 11. Status
| Area | State | Notes |
|---|---|---|
| Research | ✅ done | 2026-11-12 |
| Environment (uv, env.sh, mlrun) | ✅ done | uv 0.13.8 in `.tools/`; Python 3.12 managed by uv |
| Contracts (`schema.py`, `types.ts`, engine/arrangement/client interfaces) | ✅ done | stubs in place for engine, score builder, interpretation engine |
| Frontend scaffold (Vite 8, React 19, TS 7, Vitest, Playwright→Chrome) | ✅ done | `npm run typecheck` / `npm test` green |
| Backend env (FastAPI, pydantic, numpy/scipy, mido, pyphen) | ✅ done | `uv sync --project backend` |
| Fixtures | ✅ done | `fixtures/synth_pop` (4/4, 96 BPM, G), `fixtures/synth_waltz` (3/4, 126 BPM, Dm, pickup) with exact truth; 3 CC songs in `data/test-songs` |
| Tools: separate · rhythm · harmony · vocals · notes | ✅ done (reviewed) | 2026-11-13 suites: separate 135 · rhythm 59 · harmony 69 · vocals 133 · notes 73 passed; `scripts/setup.sh` verified all weights |
| Backend core + API | ✅ done (reviewed) | 424 tests passed |
| Score builder + exports | ✅ done (reviewed) | checked on real tool output for two real songs |
| Frontend shell + design system | ✅ done (reviewed) | |
| Audio engine | ✅ done (reviewed) | 13/13 audio e2e in Chrome |
| Editor (waveform, spectral, multitrack, lanes) | ✅ done (reviewed) | |
| Sheet + interpretation engine | ✅ done (reviewed) | |
| Chords & lyrics chart | ✅ done (reviewed) | |
| Practice (sing · piano · guitar) | ✅ done (reviewed) | 8/8 e2e in harness and in the app; real-hardware session (mic, MIDI keyboard, Bluetooth) still to do |
| Integration fixes (2026-11-13) | ✅ done | 1202 frontend unit tests, `tsc` clean, 21 shell/editor/sheet e2e against a real backend |
| End-to-end test on real songs | ✅ done | 2026-11-13, "Is It Right?" (3:00) through the running app at best quality in 5 min 30 s (separation 4 min 40 s): G♯ minor, 135 BPM, 8 named sections, 48 chords, 302 melody notes, 33 lyric lines, guitar and bass parts; every view checked in Chrome with no console errors |
| Real-hardware practice session (mic, MIDI keyboard, Bluetooth latency) | ⬜ not started | needs the user |
| Mac app (desktop/, Electron) | ✅ done (this Mac) | `desktop/build-mac.sh` → /Applications/Overtone.app; self-test passes (engine start/stop, title bar, MIDI, Open With); ad-hoc signed |
| Public release (installer for other Macs, Publik listing) | ⬜ later | see §13 |

## 12. Decision log
| Date | Decision | Why |
|---|---|---|
| 2026-11-12 | Local web app (FastAPI + React in Chrome), not a native shell | fastest path; notation libraries are JavaScript; Chrome has Web MIDI |
| 2026-11-12 | Each ML tool is an isolated uv project run as a subprocess | conflicting pins, crash isolation, memory release |
| 2026-11-12 | All environments, caches and models on the SSD; uv binary in `.tools/` | internal disk has ~14 GB free |
| 2026-11-12 | uv-managed Python interpreters stay on the internal disk (~100 MB) | unpacking them on exFAT fails |
| 2026-11-12 | Ticks at 480 ppq + seconds-as-performed on every event | notation needs the grid; practice needs real timing |
| 2026-11-12 | alphaTab for notation, driven by our own clock | most complete open engine; its player cannot mix with a backing track |
| 2026-11-12 | Rule-based arrangements, client-side | instant switching; ML arrangers are non-commercial and less playable |
| 2026-11-12 | Personal build may use non-commercial model weights | flagged per model; must be replaced before any commercial use |
| 2026-11-12 | `separate` runs BS-RoFormer SW through its own vendored MSST-style inference, not python-audio-separator | per-chunk progress, constant memory, exact length, untouched levels, fewer dependencies |
| 2026-11-12 | No librosa/numba in tools: DSP reimplemented with numpy/scipy | uv cannot install numba on exFAT (an AppleDouble file in its `.data/scripts` breaks the RECORD check) |
| 2026-11-12 | Harmony: ISMIR2019 over BTC, full mix over stems, beat-synchronous Viterbi when beats exist | better on the fixtures; stems did not help |
| 2026-11-12 | Lyrics transcribe the vocals stem with accompaniment 12 dB down; `hallucination_silence_threshold` kept | pooled WER 8.5 % vs 9.2 % stem-only and 8.9 % mix-only; removing the threshold raised WER |
| 2026-11-12 | Dependent stages re-run automatically when their inputs change (cascade) | stems or grid changes would otherwise leave stale chords/melody |
| 2026-11-12 | Tools write to a staging folder; the runner validates before moving results in | a crashed or buggy tool can never leave half-written analysis |
| 2026-11-12 | MIDI export time = audio time (lead-in bars in front) | the file lines up with the recording in a DAW |
| 2026-11-12 | Section names inferred from repetition × lyric repetition; same-name neighbours merge | the segmenter over-splits verses and double choruses |
| 2026-11-12 | Rule engine on alphaTab driven by our own clock; one master bar per score bar | the sheet cursor and practice share one timeline |
| 2026-11-12 | Editor: page-style follow, snap on by default, Shift+D 3-state, spectral tile LOD with a 96 MiB cache | readable follow while playing; bounded memory on long songs |
| 2026-11-13 | Non-model steps run without the ML lock (per-step flag) | `rhythm sections` waited >10 min in the lock queue for 1 s of CPU work |
| 2026-11-13 | Saved chord/lyric edits are remapped through the saved time map when the grid changes | edits are keyed by ticks |
| 2026-11-13 | Sheet redraws itself when shown, instead of being kept laid out in dockview's overlay; `#root` clips overflow | the hidden overlay pushed the page off screen |
| 2026-11-13 | The PATCH alone rebuilds the score (no follow-up `/process`) | avoided a second rebuild and a queued/processing flicker |
| 2026-11-13 | Practice wait mode pauses on the engine's rendered position | `getTime()` is latency-compensated; pausing on it overshot the chord by the output latency (~170 ms) |
| 2026-11-13 | Playwright artifacts go to a folder per run | concurrent runs wiped each other's artifacts |
| 2026-11-13 | Mac app = Electron shell around the unchanged engine and web UI (desktop/) | same Chromium engine as Chrome (Web MIDI, AudioWorklet); Tauri's WebKit has no Web MIDI; a native rewrite would gain only a few ms of audio latency |
| 2026-11-13 | The app starts/stops its own engine via run.sh and reuses one already running | one code path for app and browser; ./run.sh keeps working |

## 13. Open questions / backlog
- Is SheetSage2 usable on this Mac, and is it better than our pipeline for melody and chords?
- Real-room accuracy of microphone guitar-chord checking.
- Drum notation; multi-meter songs; triplet-heavy and swung material.
- A proper editing layer (move bar lines, edit notes).
- iPhone/iPad.
- **Public release** (for Publik, publikhq.com): bundle the engine in the app or install it on first launch; one shared Python environment instead of five; models downloaded on first launch with progress; Developer ID signing + notarization; GitHub releases with a .dmg; "Sign in with publik" module (Electron main, TypeScript) and its self-test; make the repo public with a licence. Apple Silicon only at first (MLX Whisper).
- An optional assistant that turns "easy jazzy version in a lower key" into interpretation settings.
- User markers ("M add marker"): needs a markers field in Song or Score.
- Known limits carried from the reviews: Basic Pitch window-seam splits every 1.64 s (a cross-faded windowing draft exists); ~15 missing bass whole notes on "Feel (Stripped)"; other-part pads start ~200 ms late; lyrics can overlap under dense 16th-note syllables (~5 %, alphaTab spacing); harmony's key table leans toward minor (~0.37 nats; normalisation fix designed); BTC frames may be ~46 ms early; harmony's chunked path for > 12-min songs never run on real audio; re-running `rhythm` renumbers ticks without moving saved edits; a CJK word spread over several notes isn't split per character.
- Re-run `rhythm` with an anchor so saved edits survive a new beat grid.
