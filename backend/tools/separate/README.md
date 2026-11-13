# overtone-separate: stem separation

Pipeline stage 3 (`separate`, spec §3.1-3.3). Splits `audio.wav` into stems:
`vocals, drums, bass, guitar, piano, other` (`best`) or `vocals, drums, bass, other` (`fast`).
Each stem is a 44.1 kHz stereo PCM16 WAV with exactly the input's sample count, plus a
`separation.json` (`SeparationFile` in `backend/overtone/schema.py`).

```sh
. scripts/env.sh                   # from the project root
cd backend/tools/separate          # tools run from their project folder (the package is not installed)
uv run --project . python -m overtone_separate setup --out "$OVERTONE_ROOT/.cache/setup/separate" --quality all
"$OVERTONE_ROOT/scripts/mlrun" uv run --project . python -m overtone_separate separate \
    --input "$OVERTONE_ROOT/data/songs/<id>/audio.wav" --out "$OVERTONE_ROOT/.cache/separate/out"
```

`scripts/mlrun` holds the machine-wide one-model-at-a-time lock; the backend's job runner adds it
itself. `scripts/setup.sh` runs `setup` for every tool.

## Command line

| Command | Options | Result |
|---|---|---|
| `setup` | `--out DIR` `[--quality fast\|best\|all]` (default `all`) `[--model ID]` `[--models-dir DIR]` | downloads and SHA-256-verifies the weights into `$OVERTONE_MODELS_DIR/separation/<model>/`; idempotent; the `result` event lists the weight files |
| `separate` | `--input FILE --out DIR` `[--quality fast\|best]` (default `best`) `[--device auto\|mps\|cpu]` `[--precision auto\|fp32\|fp16]` `[--model ID]` `[--overlap N]` `[--no-download]` `[--models-dir DIR]` | `DIR/separation.json` and `DIR/<stem>.wav` |

- **stdout is JSON Lines only** (spec §3.2): `progress` (per chunk: `"Separating (chunk 12/38, ~85 s left)"`),
  `log`, then `result` (`files`: absolute paths, `separation.json` first) or `error`. Anything a library
  prints to stdout is redirected to stderr at the file-descriptor level, so it cannot corrupt the stream.
- Exit codes: `0` ok, `1` unexpected failure (traceback on stderr), `2` bad arguments, `3` unreadable input,
  `4` weights missing and not downloadable, `5` requested device unavailable, `6` the stems cannot be
  written (disk full, no permission), `130` interrupted (SIGINT), `143` terminated (SIGTERM).
- `separation.json`: `{"tool": {"name": "separate", "version", "model": "BS-RoFormer SW" | "Demucs htdemucs",
  "device": "mps" | "cpu", "elapsed_s"}, "stems": {"vocals": "vocals.wav", ...}, "sample_rate": 44100,
  "num_samples": N}`; stems are listed in canonical order.
- Stems are written while the separation runs, under `.<stem>.wav.partial`, and renamed when complete;
  a failed run, or one stopped with SIGTERM/SIGINT (handled within a few seconds, at most one chunk),
  leaves no stem files. Only SIGKILL can leave hidden `.partial` files behind (the backend's staging
  folder is discarded anyway).
- `--device auto` uses the Apple GPU (MPS) and redoes the whole separation on the CPU if the model fails
  there (e.g. out of GPU memory); errors writing the stems are reported at once (exit 6), not retried.
  `--device mps` never falls back.
- `--precision auto` = float16 autocast for BS-RoFormer on MPS, float32 otherwise. Demucs always runs in
  float32 (an explicit `--precision fp16` for it logs a warning). A BS-RoFormer chunk whose float16 output
  contains NaN/inf is recomputed in float32; any NaN/inf left in model output is zeroed and reported in a
  `log` warning, never silently.
- Missing weights are downloaded on first use (with progress events) unless `--no-download`; normally
  `scripts/setup.sh` has installed them. Once present the tool runs offline. A complete `.partial` left by
  an interrupted run is verified and kept; a resumed download that fails its SHA-256 is fetched again from
  scratch before the next mirror is tried.
- Input: anything libsndfile reads. Mono is copied to both channels, >2 channels keep the first two,
  other sample rates are resampled to 44.1 kHz (soxr VHQ) and reported in a `log` warning.

## Models

| `--quality` / `--model` | Stems | Weights | Licence of the weights |
|---|---|---|---|
| `best` = `bs_roformer_sw` | 6: vocals drums bass guitar piano other | `BS-Roformer-SW.ckpt`, 699 MB (fp32, 174.7 M params), SHA-256 `24e7d35e…`; from [enerjazzer/BS-ROFO-SW-Fixed](https://huggingface.co/enerjazzer/BS-ROFO-SW-Fixed) (pinned revision) or the python-audio-separator mirror | 🔴 **unknown / possibly CC BY-NC-SA 4.0** (community checkpoint by jarredou, trainer and data undisclosed). **Personal, non-commercial use only.** |
| `fast` = `htdemucs` | 4: vocals drums bass other | `955717e8-8726e21a.th`, 84 MB, from `dl.fbaipublicfiles.com/demucs` | 🟡 no explicit licence (Demucs author: "not clear"); trained on MUSDB18-HQ + internal songs. Treat as non-commercial. |
| `htdemucs_6s` (opt-in) | 6 | `5c90dfd2-34c22ccb.th`, 55 MB | 🟡 as above |
| `htdemucs_ft` (opt-in) | 4 | 4 × 84 MB bag, one fine-tuned model per stem | 🟡 as above |

Code: the BS-RoFormer architecture is vendored in `overtone_separate/roformer.py` from ZFTurbo's
Music-Source-Separation-Training and lucidrains' BS-RoFormer (both MIT, notices in the file);
Demucs comes from the `demucs` 4.1.0 package (MIT). US patent 12,542,148 (ByteDance) covers band-split
transformer separation; irrelevant for this personal build, relevant for any product.

### Why these models

The research brief (§3) named BS-RoFormer SW as the best open multi-stem model (MVSEP: vocals 11.30,
bass 14.62, drums 14.11, guitar 9.05, piano 7.83 dB) and a two-pass alternative (Kim Mel-Band RoFormer
or viperx BS-RoFormer for vocals, then htdemucs_6s on the instrumental). SW in one pass beats that
alternative on every stem by the published numbers (vocals 11.30 vs 10.98/10.87 dB; guitar 9.05 vs 5.22;
piano 7.83 vs 2.23) and it meets the time target on this Mac (measured below), so the two-pass path was
not built. `fast` is htdemucs as in spec §3.3: htdemucs_6s's piano stem is unusable (2.2 dB) and would
only add work for the notes stage.

python-audio-separator (MIT) can run SW, but it normalises output levels, writes whole files at the end
and pulls in ONNX, librosa and a dozen pinned packages. This tool instead runs the same checkpoint with its
own small inference path (the vendored model plus a streaming overlap-add engine, ~850 lines), which gives
per-chunk progress, constant memory, exact sample counts and untouched levels (the stems add back up to
the mix to within about −31 dB).

## How it works

- **BS-RoFormer SW** follows MSST's inference, the setup the published scores use: reflect-pad the
  song by 6.7 s at both ends, 13.35 s chunks (588,800 samples) every 6.7 s (`num_overlap` 2), linear
  cross-fades over 10 % of a chunk. On MPS the transformers run under float16 autocast while the STFT,
  rotary angles, norms and complex masking stay in float32. The 62 per-band mask MLPs of all 6 stems are
  fused into a few batched matmuls. The vendored model matches upstream MSST's code on the SW checkpoint
  to 100-126 dB SNR per stem (CPU, fp32; the near-silent guitar of the test clip lowest), the fused mask
  estimators match the per-band MLPs to 119-139 dB;
  MPS float32 matches the CPU to 69-93 dB, MPS float16 to 38-64 dB (`test_mps_matches_cpu_for_roformer`);
  on the fixtures float16 and float32 differ by <= 0.07 dB SDR. `tests/test_roformer.py` checks the
  streaming chunker against a verbatim port of MSST's dense `demix` on a tiny model.
- **Demucs** follows `demucs.apply.apply_model(split=True, shifts=0)`: 7.8 s training segments with 25 %
  overlap and a triangular cross-fade, input standardised by the mix's mean and std (like `demucs.api`).
  `shifts=0` keeps the output deterministic.
- **Streaming:** one overlap-add buffer of one chunk; finished audio goes straight to the WAV writers.
  Memory does not grow with song length beyond the decoded input (float32, ~85 MB for 4 minutes).
- **MPS bug work-around:** with PyTorch 2.15 on macOS 26, `nn.Conv1d` on MPS returns wrong values once
  the input is 65,536 samples or longer (SNR about −3 dB against the CPU for most channel/kernel sizes
  tried, e.g. 2→8, 48→6 and 48→96 channels; 65,535 samples are exact). HTDemucs' time branch hits this:
  unpatched, its drums and bass came out 13-16 dB too quiet. `mps_fixes.py` makes every `Conv1d` split
  such inputs into exact overlapping blocks; patched HTDemucs on MPS matches the CPU to 80-120 dB SNR,
  and `test_mps_matches_cpu_for_demucs` guards it.
- **Levels:** no normalisation. Samples beyond full scale are clipped when converting to PCM16 and the
  count is reported in a `log` warning (a few dozen samples on loud masters, e.g. 13-45 drum samples
  peaking at 1.2 in the 30 s "Is It Right?" excerpt).
- **DC:** BS-RoFormer zeroes the STFT's DC bin (`zero_dc`, as upstream MSST does), so `best` stems do not
  carry a DC offset of the mix (music has none to speak of). Demucs stems share the mix's DC equally.

## Measured results (Apple M4, 10-core GPU, 32 GB, PyTorch 2.15, macOS 26)

### Speed and memory on a 4-minute song

"Let It In" (Josh Woodward, CC BY 4.0), 241.6 s, converted to `audio.wav` like the ingest stage does;
`tests/test_benchmark.py`, model weights already installed. Two runs on 2026-11-12 (first / second
figure); the machine was shared with other jobs (Chrome/Playwright tests use the same GPU), so times
vary by up to 2x between runs.

| `--quality` | Model | Device | Total time | Model load | Separation | Chunks | Peak memory (footprint) | Peak RSS | Mix − Σstems |
|---|---|---|---|---|---|---|---|---|---|
| `fast` | htdemucs, fp32 | MPS | **35.5 s** / **18.4 s** | 0.3 / 0.2 s | 34.1 / 17.6 s (0.14× / 0.07× real time) | 42 | **2.27 / 2.15 GiB** | 1.20 / 1.08 GiB | −31.7 dB |
| `best` | BS-RoFormer SW, fp16 | MPS | **228 s** / **197 s** (3.8 / 3.3 min) | 1.2 s | 225 / 195 s (0.93× / 0.81× real time) | 39 | **4.40 / 4.37 GiB** | 0.63 / 0.60 GiB | −31.5 dB |

(A third `fast` run, while other jobs kept the CPU busy, took 41.7 s; separating a 30 s excerpt with
`best` took 44 s in one run and 76 s in another.)

- "Total time" is the tool's `elapsed_s` (decode, load, separate, write). Add ~2-20 s for `uv run` and
  `import torch` (20 s only on the first run after boot: cold exFAT file cache).
- Peak memory is the process's physical footprint (`proc_pid_rusage`, the "Memory" column of Activity
  Monitor; `/usr/bin/time -l` reports the same). It includes the Apple-GPU buffers (MPS peak 1.2 GiB for
  `fast`, 3.9 GiB for `best`, mostly the time-axis attention of one 13 s chunk); the classic RSS does not.
- Memory does not grow with the song beyond the decoded input: a 15-minute input (four songs back to
  back, 903.9 s) ran `fast` in 89 s (0.10× real time) with a 3.2 GiB peak footprint (measured before
  Demucs' input standardisation stopped making two extra full-length temporaries, so now somewhat lower).
  `best` keeps only the input (85 MB per 4 minutes) besides its fixed per-chunk working set.
- CPU fallback (`--device cpu` or after a GPU failure): one SW chunk takes ~12-19 s instead of ~6-7 s
  (a 4-minute song ~8-12 minutes); htdemucs runs at ~0.75× real time.

### Quality on the synthetic fixtures

SDR in dB of each stem against the fixture's true stem (`tests/metrics.py`: plain whole-track SDR,
both channels; higher is better). The fixtures are FluidSynth renders, not studio recordings, so the
numbers rank the models but are not comparable with published MUSDB/MVSEP figures. A 4-stem model's
`other` is compared with the sum of the true guitar, piano and other stems.

Fixture A, `synth_pop` (57 s; vocals = GM "Voice Oohs", acoustic guitar in the chorus only, `other` = a pad):

| Model | vocals | drums | bass | guitar | piano | other | mix − Σstems | time |
|---|---|---|---|---|---|---|---|---|
| **best**: BS-RoFormer SW, fp16 | **9.7** | **20.6** | **15.1** | **4.6** | **8.1** | 1.2 | −30.9 dB | 66 s |
| BS-RoFormer SW, fp32 | 9.7 | 20.6 | 15.1 | 4.6 | 8.1 | 1.2 | −31.0 dB | 84 s |
| SW, 409,600-sample chunks (python-audio-separator's setting) | 9.4 | 20.3 | 14.8 | 4.6 | 7.9 | 1.0 | −31.1 dB | 68 s |
| SW, no overlap (`--overlap 1`) | 5.6 | 20.4 | 13.0 | 4.5 | 7.1 | −2.9 | −30.1 dB | 33 s |
| **fast**: htdemucs | 7.0 | 16.4 | 10.6 | – | – | 4.2 | −30.9 dB | 6.4 s |
| htdemucs_6s | 9.6 | 16.5 | 10.3 | 1.0 | 2.6 | 2.1 | −18.0 dB | 7.8 s |
| htdemucs_ft | 8.6 | 17.1 | 11.1 | – | – | 5.2 | −22.6 dB | 26.2 s |

Fixture B, `synth_waltz` (29.6 s; vocals, drums, bass, piano; no guitar and no other):

| Model | vocals | drums | bass | piano | guitar / other leakage | mix − Σstems | time |
|---|---|---|---|---|---|---|---|
| **best**: BS-RoFormer SW, fp16 | **20.3** | **13.5** | **17.0** | **14.4** | −90 / −81 dB | −37.7 dB | 42 s |
| **fast**: htdemucs | 11.5 | 9.8 | 13.0 | (other 6.6) | – | −35.4 dB | 4.1 s |
| htdemucs_6s | 12.1 | 10.4 | 12.5 | 5.6 | −66 / −67 dB | −17.5 dB | 4.7 s |
| htdemucs_ft | 12.0 | 11.1 | 13.1 | (other 7.0) | – | −24.9 dB | 14.7 s |

Times are separation only (model loaded, Apple GPU). Short clips cost relatively more for SW because
the song is padded by 6.7 s at both ends.

- **Vocals check (required):** the vocals stem correlates with the true vocals at 0.949 (A) / 0.995 (B)
  for `best` and 0.898 / 0.965 for `fast`, against at most 0.09 with any other true stem.
- float16 costs nothing measurable (≤ 0.07 dB) and saves 13-25 % time, so it is the default on MPS.
- MSST's chunking beats python-audio-separator's shorter chunks by 0.2-0.6 dB; overlapping chunks matter
  (no overlap loses 4-8 dB of vocal SDR at chunk boundaries).
- Real music, "Is It Right?" excerpt (30 s, full band): the vocals stem averages −17.0 dBFS (`best`) /
  −17.8 dBFS (`fast`) while words are sung and −47 / −48 dBFS (median) in the word-free gaps.

## Tests

```sh
. scripts/env.sh && cd backend/tools/separate
uv run --project . pytest -m "not slow"                       # ~15-30 s: no weights or GPU needed
scripts/mlrun uv run --project . pytest -m slow -s             # ~5 min: real separations + SDR report
OVERTONE_SEPARATE_BENCH=1 scripts/mlrun uv run --project . pytest tests/test_benchmark.py -s   # ~6 min
```

(`scripts/mlrun` = `"$OVERTONE_ROOT/scripts/mlrun"`.) Slow tests take the ML lock themselves when pytest
does not run under `mlrun`. Outputs go to `.cache/separate/` (never `/tmp`); `quality.json` next to each
run holds its SDR report and `.cache/separate/benchmark.json` the benchmark.

- `test_engine.py`: overlap-add reconstructs the input exactly for any length/overlap, streams in order,
  reflect padding matches numpy.
- `test_roformer.py` (tiny random model, no weights): the streaming BS-RoFormer inference equals a verbatim
  port of MSST's dense `demix` for every length regime and overlap; fused mask estimators equal the
  per-band MLPs; the rotary embedding equals `rotary-embedding-torch`; meta-device checkpoint loading
  reproduces the saved model; float16 overflow is recomputed in float32; NaN/inf output is counted.
- `test_demucs_backend.py` (tiny random HTDemucs): the streaming Demucs loop equals
  `demucs.apply.apply_model(split=True, shifts=0)`, for single models and bags, with a DC offset.
- `test_orchestration.py` (fake model): GPU failure -> CPU retry with a moving progress bar, `--device mps`
  never retried, write failures exit 6 without a retry and leave nothing behind, the precision that is
  reported is the one that runs.
- `test_audio.py`: decoding/conforming inputs, PCM16 writer (exact frames, clipping, cleanup).
- `test_download.py`: verification, mirror fallback, resume (HTTP Range), corrupted files, leftover partial
  downloads, offline errors.
- `test_protocol.py`: library output on fd 1 cannot reach the event stream, monotonic throttled progress,
  unencodable text.
- `test_cli.py`: JSON Lines protocol, error events and exit codes, `setup`.
- `test_separation.py` (slow): the output contract (validated with the backend's own pydantic
  `SeparationFile`), per-chunk progress, SDR floors per stem on both fixtures, vocals correlate best with
  the true vocals, absent instruments stay silent, stems sum to the mix, on the real excerpt the vocals
  stem follows the sung lines, GPU and CPU agree for Demucs and for BS-RoFormer (float32 and float16),
  and a 0.5 s input still works.
- `test_benchmark.py` (opt-in): both qualities on "Let It In" (4 min): wall time, device, peak memory.

## Environment notes

- `sympy` is excluded through `[tool.uv] override-dependencies`: its wheel has a `.data` man page, and on
  the exFAT volume macOS writes a `._isympy.1` AppleDouble file during the install, which makes uv abort
  ("RECORD file doesn't match wheel contents"). Only `torch.compile`/symbolic shapes need it.
- uv resolves for Apple Silicon only (`[tool.uv] environments`).
- First run after a reboot: `import torch` takes ~20 s on the exFAT volume (cold file cache).
