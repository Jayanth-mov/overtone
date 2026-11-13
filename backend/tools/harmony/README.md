# overtone-harmony: chords and key

Pipeline stage 4 (`harmony`, spec §3.1-3.3). Two commands write `analysis/chords.json`
(`ChordsFile`) and `analysis/key.json` (`KeyFile`), as defined in `backend/overtone/schema.py`.

```sh
. scripts/env.sh                      # from the project root
cd backend/tools/harmony              # tools run from their project folder (the package is not installed)
uv run --project . python -m overtone_harmony setup --out "$OVERTONE_ROOT/.cache/setup/harmony"
"$OVERTONE_ROOT/scripts/mlrun" uv run --project . python -m overtone_harmony chords \
    --input "$SONG/audio.wav" --stems-dir "$SONG/stems" --beats "$SONG/analysis/beats.json" --out "$OUT"
"$OVERTONE_ROOT/scripts/mlrun" uv run --project . python -m overtone_harmony key \
    --input "$SONG/audio.wav" --chords "$OUT/chords.json" --out "$OUT"
```

`scripts/mlrun` holds the machine-wide one-model-at-a-time lock (the backend's job runner adds it
itself); `scripts/setup.sh` runs `setup` for every tool.

## Command line

| Command | Options | Result |
|---|---|---|
| `setup` | `--out DIR [--quality fast\|best] [--models-dir DIR]` | downloads both chord models (41 MB) into `$OVERTONE_MODELS_DIR/harmony/{ismir2019,btc}/`, checks size + SHA-256, runs a short self-test on synthetic chords; idempotent; the `result` event lists the weight files. `--quality` is accepted for the common contract: both models are small and always installed |
| `chords` | `--input FILE --out DIR [--stems-dir DIR] [--beats beats.json] [--model ismir2019\|btc] [--source auto\|mix\|stems\|both] [--device auto\|mps\|cpu] [--models-dir DIR]` | `DIR/chords.json` |
| `key` | `--input FILE --out DIR [--chords chords.json]` | `DIR/key.json` |

- **stdout is JSON Lines only** (spec §3.2): `progress` (the first one, "Starting", comes before the
  slow torch/librosa imports), `log`, then `result` (`files`: absolute paths) or `error`. Library
  output is redirected to stderr at the file-descriptor level, so it cannot corrupt the stream.
- Exit codes: `0` ok, `1` failure (message in the `error` event, traceback on stderr), `2` bad
  arguments, `130` interrupted. Result files are written atomically at the very end.
- Inputs: anything libsndfile reads (WAV, FLAC, AIFF, OGG, MP3) at any rate and channel count; other
  formats go through librosa/audioread. Stems are read as `<stems-dir>/<stem>.wav` for the canonical
  names only (no globbing: exFAT leaves `._*` files around); a stem whose length differs from the
  mix is padded/trimmed with a warning.
- Weights must have been installed by `setup`; a missing model is an `error` event that says how
  to fix it. After setup the tool runs offline.
- `--device auto` = Apple GPU (MPS) when available. MPS and CPU give the same chords (max
  log-probability difference 2e-5, identical frame decisions on the fixtures). `key` is CPU-only.

### chords.json

```json
{"tool": {"name": "harmony", "version": "0.1.0", "model": "ISMIR2019 large-vocab", "device": "mps", "elapsed_s": 2.181},
 "chords": [{"start": 0.0, "end": 0.9762, "label": "N", "confidence": 0.729},
            {"start": 0.9762, "end": 2.4048, "label": "D:min", "confidence": 0.767},
            {"start": 2.4048, "end": 3.8333, "label": "A:7", "confidence": 0.543},
            {"start": 3.8333, "end": 5.2619, "label": "D:min", "confidence": 0.904}, …]}
```
(fixture B, `--beats` with its true beats: the boundaries are the bar lines.)

- Labels are Harte syntax with one root spelling per pitch class (`C C# D Eb E F F# G Ab A Bb B`;
  the score builder respells for the key): `N`, `C:maj`, `A:min7`, `G:maj/3`, `Bb:sus4(b7)`, …
  The default dictionary (ISMIR2019 "submission") has 25 types: maj, min, dim, aug, maj7, 7, min7,
  hdim7, dim7, maj9, 9, min9, 11, 13, sus2, sus4, sus4(b7) and the inversions maj/3, maj/5, min/b3,
  min/5, maj/2, maj/b7, min/2, min/b7. There is no maj6/min6 in it: a C6 comes out as A:min7 or
  C:maj (same notes). BTC uses 14 types (incl. maj6, min6, minmaj7) without inversions. All 3,145
  labels either model can produce parse in the score builder (`overtone.score.theory.parse_chord`).
- Segments are contiguous, cover `0 … duration` exactly, and consecutive identical labels are merged.
- `confidence` = the model's mean posterior probability of exactly that label over the segment
  (0..1). Sevenths and inversions naturally score lower than plain triads (the A:7 above is right).
- With `--beats`, chords change **only on beats** (beat-synchronous decoding): no sub-beat flicker,
  and every boundary is a beat time from `beats.json`. Without beats, a frame-level Viterbi pass
  with a change penalty removes flicker (on a real song, no chord shorter than a beat either way).
- Times are seconds of the input file (raw model output; the score builder quantizes).

### key.json

```json
{"tool": {"name": "harmony", "version": "0.1.0", "model": "Key profiles + chords", "device": "cpu", "elapsed_s": 0.778},
 "tonic": "D", "mode": "minor", "confidence": 0.9998,
 "alternatives": [{"tonic": "A", "mode": "minor", "score": 0.0001}, {"tonic": "F", "mode": "major", "score": 0.0001}, …]}
```

`confidence` and each `score` are probabilities over the 24 keys (together at most 1); `alternatives`
lists the next four keys, best first (the chosen key is not repeated). The model string is
"Key profiles" when no chords were given. Tonic spellings match the score builder's defaults
(`Db` major, `C#` minor, `F#` major/minor, `Eb` minor, `G#` minor, `Bb` minor…).

## How it works

### Chords
1. **Input** (`--source`). `auto` (default) = the full mix, also when stems exist: on the fixtures
   and on a real song the stems were no better (see "Evaluation"). `stems` sums the pitched
   accompaniment stems (bass+guitar+piano+other, i.e. the mix minus vocals and drums); `both` runs
   the model on the mix and on the stems and averages the log-probabilities.
2. **Model** (`overtone_harmony/models.py`), 22.05 kHz mono:
   - `ismir2019` (default): Jiang, Chen, Li, Xia, *Large-vocabulary chord transcription via chord
     structure decomposition*, ISMIR 2019. Hybrid CQT (288 bins, 36/octave from F#0, hop 512 =
     23 ms, tuning estimated) → the 5 released CNN+BiLSTM models (cross-validation splits) averaged →
     per-frame probabilities of root/triad, bass, 7th, 9th, 11th, 13th → log-likelihood of every chord
     in the dictionary (upstream `XHMMDecoder.get_chord_tag_obs`). Inputs over 12 minutes run in
     overlapping chunks to bound memory.
   - `btc`: Park et al., *A Bi-Directional Transformer for Musical Chord Recognition*, ISMIR 2019,
     large vocabulary (170 classes; "X" = unknown is dropped). CQT 144 bins, 24/octave, hop 2048
     (93 ms) over the whole signal, 108-frame windows with 50 % overlap, log-probabilities averaged
     with a Hann taper (upstream: 10 s chunks, back-to-back windows, per-frame argmax).
3. **Decoding** (`overtone_harmony/decode.py`): Viterbi over *units* (model frames, or beat
   intervals with `--beats`). A unit's evidence is the time integral of the frame log-likelihoods
   inside it; staying on a chord is free, changing costs a penalty (ISMIR2019: 30 per change, 22 on
   a downbeat; BTC: 10 / 7). The beat grid is extended before the first and after the last beat at
   the median period, gaps longer than 1.5 beats are subdivided, and slivers under half a beat at the
   file edges are merged, so the units cover the whole file.

### Key
`overtone_harmony/keyfind.py`, CPU only, no model weights:
1. **Profiles.** Constant-Q magnitude (C1-B7, 36 bins/octave, tuning estimated, hop 93 ms),
   harmonic part kept with a median-filter soft mask on the CQT itself (time vs frequency,
   Fitzgerald-style HPSS) to suppress drums, log-compressed, folded to 12 pitch classes separately
   for treble (C3 up) and bass (C1-B2, added at half weight). Pearson correlation with the
   Krumhansl-Kessler (1982), Temperley (2007, Kostka-Payne) and Albrecht-Shanahan (2013) major/minor
   profiles, averaged.
2. **Chords** (with `--chords`): duration × (0.25 + 0.75·confidence) weighted mean log-likelihood of
   the chord sequence under each key, from a table of chord frequency by scale degree and triad
   family (a graded diatonic fit: the tonic chord highest, other diatonic chords high; bVII, iv, i
   in major and V, IV, I in minor moderately, symmetric so a recogniser's major/minor-third errors
   cannot flip the mode alone; chromatic chords low), +1 if the song ends on the key's tonic chord,
   +0.5 if it starts on it. This is what separates relative keys (G major vs E minor, F major vs
   D minor) and parallel keys.
3. **Combination.** score = 15 × mean profile correlation + 4 × chord log-likelihood + bonuses,
   softmax over the 24 keys.

## Evaluation

All runs on this Mac (M4, 10-core GPU) with `scripts/mlrun`; fixture scores are mir_eval chord
metrics (duration-weighted, against `truth.json`, `N` regions included). Reproduce with
`python -m overtone_harmony.evaluate` (add `--stems-dir-for` / `--beats-for` for separated stems
and the rhythm tool's beats).

### Fixtures: model and beats (full-mix input)

| Model | Beats | synth_pop majmin / sevenths | synth_waltz majmin / sevenths |
|---|---|---|---|
| **ISMIR2019 (default)** | none | 0.978 / 0.978 | 0.963 / 0.963 |
| ISMIR2019 | true beats | **0.989 / 0.989** | 0.968 / 0.968 |
| ISMIR2019 | rhythm tool's beats | 0.982 / 0.982 | 0.961 / 0.961 |
| BTC | none | 0.947 / 0.904 | 0.948 / 0.902 |
| BTC | true beats | 0.974 / 0.930 | 0.984 / 0.936 |
| BTC | rhythm tool's beats | 0.967 / 0.923 | 0.977 / 0.930 |

- `root` equals `majmin` in every row: no chord is wrong at triad level. ISMIR2019 finds exactly the
  24 and 20 chord segments of the truth, including D:7, A:7 and Cmaj7. What remains is timing: the
  final chord rings 0.5-1.5 s into the tail that the truth labels `N` (1-3 % of these short files),
  plus boundary jitter without beats. BTC also reads one D:7 and one A:7 as plain triads.
- The rhythm tool's beats (Beat This!) are within 70 ms of the truth for 97 % (A) and 100 % (B) of
  beats, all downbeats right, so beat-synchronous results are close to the true-beat ones.
- Penalty sensitivity: ISMIR2019 scores are identical for change penalties 15, 30 and 45; BTC for
  6 and 10 (3 is 1 point better on fixture A but leaves single-beat chords on real music).
- Upstream BTC procedure vs ours (frame level, no beats): synth_pop 0.965 / 0.898 with 26 segments
  vs 0.947 / 0.904 with 23; synth_waltz 0.943 / 0.929 with 23 segments vs 0.948 / 0.902 with 20.
  Same accuracy, less fragmented, and it allows beat-synchronous decoding.
- **Default: ISMIR2019** (higher on every row, keeps sevenths and inversions; also the stronger
  published result, 76.4 % majmin / 64.2 % sevenths on held-out Billboard). BTC stays available.

### Mix or stems? (ISMIR2019, true beats, stems from the separation tool)

| Input | synth_pop | synth_waltz |
|---|---|---|
| mix | 0.989 / 0.989 | 0.968 / 0.968 |
| bass+guitar+piano+other, BS-RoFormer 6-stem ("best") | 0.989 / 0.989 | 0.984 / 0.984 |
| bass+other, htdemucs 4-stem ("fast") | 0.989 / 0.989 | 0.984 / 0.936 |
| mix and RoFormer stems averaged | 0.989 / 0.989 | 0.968 / 0.968 |

The waltz gain is entirely the last chord's ring-out (the stems decay sooner); inside the music the
chords are the same, and the htdemucs stems lose an A7. On the real song below (RoFormer stems) the
stems agree slightly *less* with the published chords (96.8 % vs 97.4 %; root+triad 95.5 % vs 96.1 %),
and averaging both equals the mix. So `--source auto` uses the **mix**: as accurate, and chords do not
depend on separation succeeding. `--source stems|both` remain available.

### Real song: "Let It In" (Josh Woodward, CC BY 4.0, 241.6 s)

The artist's page lists key **D minor**, 121 bpm, 4/4 and the chords of each section (verse: Dm
Dm7sus2 D6 · Dm C6 G/B Bbmaj7 · Am A; chorus: F Fmaj7 Dm A/C# · Gm6 Gm A A7 · Dm A; solo: A A7 F#7 ·
Bm Bm7 E7sus2/G# · A A7 D · Bb C · Dm A), without timings, so this is a sanity check:

- **Key:** D minor, audio only p = 0.86; with the detected chords p = 0.999. ✓
- **Chords** (default: ISMIR2019, mix, beats from the rhythm tool at 120.5 bpm): 97 segments, median
  length 1.98 s (one bar), none shorter than a beat. **97.4 %** of the chord time is a chord whose
  notes are contained in (or contain) one of the published chords; **96.1 %** matches a published
  chord at root + triad level. Most used: Dm 73 s, A 52 s, Gm 24 s, F 20 s, C 10 s, G/D 10 s, Bb 9 s,
  Am 8 s, C#:aug 5 s (the Dm/C# of the verse's descending bass line), G/B 5 s, D 5 s, Fmaj7 4 s.
- Without beats: 96 segments, 97.6 %; BTC: 106 segments, 96.7 %; mean confidence 0.64 (BTC 0.73).

Other real songs (no reference): "Feel (Stripped)" → F# minor (p 0.84, A major 0.15; chords F#m, D,
Dmaj7, A, F#m7, Bm7); "Is It Right?" → G# minor (audio alone undecided, G# minor 0.36 vs Ab major
0.32; the Ab:min chord covering 111 of 180 s settles it with chords).

### Key on all cases

| Case | Audio only | + chords |
|---|---|---|
| Fixture A (G major) | G major 0.94 ✓ | G major 1.00 ✓ |
| Fixture B (D minor) | D minor 0.90 ✓ | D minor 1.00 ✓ |
| Let It In (D minor, artist) | D minor 0.86 ✓ | D minor 1.00 ✓ |
| Feel (Stripped) | F# minor 0.86 | F# minor 0.84 |
| Is It Right? | G# minor 0.36 | G# minor 1.00 |
| Is It Right?, 30 s chorus excerpt | Ab major 0.69 | G# minor 0.75 (Ab major 0.23) |

The slow tests also check both fixtures with the *detected* chords (G major, D minor).

### Speed and memory (4-minute song, "Let It In", end-to-end CLI incl. Python start)

| Run | Time |
|---|---|
| chords, ISMIR2019 on MPS, with beats | 2.6-3.0 s warm; 9-12 s on the first run after install (numba/Metal caches) |
| chords, ISMIR2019 on CPU | 8.1 s |
| chords, BTC on MPS | 3.1 s |
| chords, `--source both` | 5.2 s |
| key with chords | 1.2-2.3 s |

Peak resident memory: 1.2 GB (chords), 0.6 GB (key). Other songs: 1.5-3.7 s (chords), 1.6-2.2 s (key).

## Tests

```sh
. scripts/env.sh && cd backend/tools/harmony
uv run --project . pytest -m "not slow"                             # 49 unit + CLI tests, ~5-15 s
"$OVERTONE_ROOT/scripts/mlrun" uv run --project . pytest -m slow     # 8 runs of the real models on the fixtures, ~1 min
"$OVERTONE_ROOT/scripts/mlrun" uv run --project . python -m overtone_harmony.evaluate   # the table above
```

The slow tests need `setup` first (they are skipped without weights). Outputs are validated against
the backend's pydantic contract (`ChordsFile`, `KeyFile`; pydantic is a dev dependency).

## Models and licences

| Model | Code | Weights | Size | Licence |
|---|---|---|---|---|
| ISMIR2019 large-vocabulary (default) | vendored in `backend/third_party/ismir2019_chord/` (inference subset, patched for NumPy 2) | 5 × `joint_chord_net_s{0-4}.sdict` from [music-x-lab/ISMIR2019-Large-Vocabulary-Chord-Recognition](https://github.com/music-x-lab/ISMIR2019-Large-Vocabulary-Chord-Recognition) @ `481f4ce` | 5 × 5.7 MB | 🟢 MIT (code and weights) |
| BTC large-vocabulary (`--model btc`) | vendored in `backend/third_party/btc_ismir19/` (patched for NumPy 2 and MPS) | `btc_model_large_voca.pt` from [jayg996/BTC-ISMIR19](https://github.com/jayg996/BTC-ISMIR19) @ `2682317` | 12.2 MB | 🟢 MIT (code and weights) |

Both were trained by their authors on chord annotations of commercial recordings (Isophonics,
Billboard, RWC, uspop…); the weights themselves are published under MIT. Upstream `LICENSE` files
are kept next to the vendored code; the `README.md` there lists the exact changes. The BTC
checkpoint stores a NumPy scalar, so it is loaded with `weights_only=True` plus an allow-list of
exactly the three NumPy globals it needs (never `weights_only=False`).

## Machine notes
- Environment: torch (MPS), librosa (numba), soundfile, soxr, scipy; sympy is excluded (only used by
  torch.compile). On the exFAT volume `uv sync` sometimes fails with "RECORD file doesn't match wheel
  contents … `._numba`" (macOS writes an AppleDouble file while the wheel's `.data/scripts` is being
  installed); running `uv sync` again succeeds.
- Weights are SHA-256-verified once at setup; inference only checks their sizes.
