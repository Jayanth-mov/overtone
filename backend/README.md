# Overtone backend core

The local service behind Overtone (spec [`docs/spec.md`](../docs/spec.md) §2, §3, §5): song
library, media ingest (ffmpeg, waveform peaks, spectrogram tiles), the pipeline job runner that
drives the ML tools, and the FastAPI app that also serves the built web app.

```
backend/overtone/
  schema.py      data contract (shared; not owned by this module)
  config.py      Settings from the environment (paths, binaries, limits, timeouts)
  library.py     song folders, song.json (validated, atomic writes), list/get/update/delete
  media.py       probe + convert to audio.wav, peaks, spectrogram tiles, on-demand stem media
  tools.py       tool registry: stage -> tool invocations, availability, result validation
  jobs.py        one background worker: queue, dependencies, skip-if-done, progress, cancel,
                 timeouts, crash isolation, progressive score rebuilds, restart recovery
  events.py      in-process event hub for Server-Sent Events
  system.py      GET /system: disk, tool and model status
  services.py    wiring + a per-data-folder lock (one server per library)
  toolsetup.py   behind scripts/setup.sh: sync tool envs, run each tool's `setup`
  api/           FastAPI app: routes for §5, streaming upload, SPA serving
  score/         score builder + exports (owned by the score-builder module)
```

## Running

```sh
./run.sh                    # sync env, build the web app if stale, serve on :8765, open Chrome
./run.sh --no-open --no-build --port 8766 --data-dir /path/to/library
scripts/dev.sh              # backend with --reload + Vite on :5173 (proxying /api); Ctrl-C stops both
scripts/setup.sh            # sync every tool env under backend/tools/ and download models
scripts/setup.sh --check    # only report what is installed / missing

. scripts/env.sh && uv run --project backend python -m overtone [--host H] [--port P] [--reload]
                                                                [--data-dir DIR] [--access-log]
```

`python -m overtone` refuses to start with a clear message when the port is taken or when another
server already uses the same data folder (an `flock` in the system temp folder, released
automatically even after a crash). Ctrl-C closes open event streams first, so shutdown with a
browser attached takes about a second.

### Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `OVERTONE_DATA_DIR` | `data/` | library root; songs live in `songs/<id>/` |
| `OVERTONE_MODELS_DIR` | `models/` | model weights; `.overtone-setup.json` records tool set-ups |
| `OVERTONE_TOOLS_DIR` | `backend/tools/` | tool projects |
| `OVERTONE_FRONTEND_DIST` | `frontend/dist/` | web app served at `/` |
| `OVERTONE_CACHE_DIR` | `.cache/` | scratch (setup logs) |
| `OVERTONE_FFMPEG`, `OVERTONE_FFPROBE`, `OVERTONE_UV` | PATH, `/opt/homebrew/bin`, `.tools/bin` | binaries |
| `OVERTONE_MLRUN` | `scripts/mlrun` | one-model-at-a-time wrapper; `none` disables |
| `OVERTONE_TOOL_LAUNCHER` | `uv` | `python` runs tools with this interpreter (tests) |
| `OVERTONE_MAX_UPLOAD_MB` | 1024 | upload size limit |
| `OVERTONE_MAX_DURATION_MIN` | 30 | longest accepted song (minimum is 1 s) |
| `OVERTONE_TIMEOUT_SCALE` | 1.0 | multiplies every tool timeout |
| `OVERTONE_STARTUP_TIMEOUT_S` | 3600 | max wait for a tool's first output (ML lock + env + model load) |

## Song folder

```
songs/<slug>-<6 hex>/          e.g. let-it-in-3a2a30
  song.json                    schema.Song, always schema-valid, written atomically (temp + rename)
  original.<ext>               the upload, untouched
  audio.wav                    44.1 kHz stereo PCM16 with a canonical 44-byte header (the timeline)
  stems/<stem>.wav             same format and exactly the same sample count as audio.wav
  stems/separation.json        stem name -> "<stem>.wav"
  analysis/<name>.json         beats, sections, chords, key, melody, lyrics, notes.<part>
  peaks/<name>.json            "mix" and each stem
  spectrogram/<name>/          meta.json + <i>.png
  score.json                   rebuilt after every analysis stage
  logs/<stage>.log             command lines, tool stderr, tool log events, exit codes, tracebacks
  .work/                       private staging folders for running tools (hidden, cleaned up)
```

`data/queue.json` mirrors the job queue so unfinished work survives a restart. When the library
opens, each song folder is cleared of what an interrupted run left behind: `.work/` and the hidden
temp files and folders of atomic writes (`.<name>.tmp-*`, `.<name>.render-*`, `.<name>.old-*`) in
the folder and its sub-folders. A folder whose `song.json` is invalid is skipped and reported once
(again only after the file changes).

## Ingest and derived media

* **Conversion:** `ffprobe` reads duration, channels and title/artist tags (format and stream tags,
  so ID3, MP4 atoms and Vorbis comments all work). `ffmpeg` decodes the first audio stream to
  44.1 kHz stereo PCM16 without metadata chunks. Mono is copied to both channels at full level
  (ffmpeg's default upmix would lower it by 3 dB). The upload is checked with ffprobe before a
  song is created; non-audio files get `415`.
* **Peaks** (`GET /peaks/{name}`): 256 samples per bin, per channel, int8. Values are
  `floor(min × 128)` and `ceil(max × 128)` clipped to −128..127, so digital silence is exactly 0
  and any sound is visible. `data` is base64 of `[min, max]` pairs, bin-major, channel-minor.
* **Spectrogram** (`GET /spectrogram/{name}` + tiles): mono mix of the channels; three STFT
  resolutions (Hann, n_fft 8192 / 4096 / 2048, crossovers 250 Hz and 1.2 kHz with 0.6-octave
  smooth blends) give sharp bass notes and sharp transients; hop 441 samples = **100 columns per
  second**, each column centred on its 10 ms slot. Rows are logarithmic from **f_max = 16 kHz at
  the top to f_min = 30 Hz at the bottom**: the frequency at fractional height `y` (0 = top edge,
  1 = bottom edge) is `f_max · (f_min / f_max)^y`. Power is in dBFS (a full-scale sine peaks at
  0 dB); the fixed window −100…−10 dB is mapped through a 1.6 gamma onto a 256-entry **magma**
  palette (8-bit palette PNG, no matplotlib: a polynomial fit of matplotlib's CC0 magma table,
  within 6/255 of it). Tiles are **2048 × 512 px**; tile `i` covers columns
  `[2048 i, 2048 (i + 1))`; the last tile is padded with the darkest colour. Wide tiles keep the
  file count low on exFAT. A 4-minute song renders in about 0.8 s. The mix is rendered during
  ingest; stems are rendered on first request (then cached). `meta.json` also stores the render
  parameters and the source file's size and mtime, so tiles are re-rendered automatically when the
  audio or the parameters change.

## Pipeline and job runner

One worker thread runs jobs from a FIFO queue, and stages **strictly one at a time** in spec
order (`ingest, rhythm, separate, harmony, melody, lyrics, notes, score`).

| Stage | Invocations (`--out` is a private staging folder) | Needs |
|---|---|---|
| ingest | core: ffprobe, ffmpeg, peaks, spectrogram | the upload |
| rhythm | `rhythm beats --input audio.wav` then `rhythm sections --input audio.wav --beats beats.json` | audio |
| separate | `separate separate --input audio.wav --quality <song.options.quality>` | audio |
| harmony | `harmony chords --input audio.wav [--stems-dir stems] [--beats beats.json]` then `harmony key --input audio.wav [--chords chords.json]` | audio |
| melody | `vocals melody --input stems/vocals.wav` | vocals stem |
| lyrics | `vocals lyrics --input stems/vocals.wav --mix audio.wav [--language <lang>]` | vocals stem |
| notes | `notes transcribe --input stems/<part>.wav --part <part>` for each of piano, guitar, bass present | one of those stems |
| score | core: `overtone.score.build_score` | audio |

Each invocation is `scripts/mlrun <uv> run --project backend/tools/<tool> python -m overtone_<tool>
<command> --out <staging> [options]`, run from the tool's project folder, in its own process
group, with `OVERTONE_MODELS_DIR` and the `env.sh` cache routing in its environment (and
`VIRTUAL_ENV`/`PYTHONPATH` removed). Optional inputs are passed only when they exist at the moment
the invocation starts.

* **Dependencies.** A stage whose inputs are missing or whose tool is not installed (no project,
  no `overtone_<tool>/__main__.py`, or no `.venv` yet) is marked `skipped` with a message such as
  "The notes tool is not installed (backend/tools/notes is missing)" or "Needs the vocals stem
  (run separation first)". Later stages still run. If ingest fails, everything else is skipped.
* **Results that change ripple downstream.** When a stage produces new or different results, the
  stages computed from them are added to the same job and run (forced), shown as "Queued: the
  stems changed" / "Queued: the beat grid changed" ("… are ready" / "… is ready" the first time):
  `separate` (a different separation model or stem set) → `harmony`, `melody`, `lyrics`, `notes`;
  `rhythm` (a different beat grid) → `harmony`. So switching Fast → Best and re-running only
  separation also transcribes the new guitar and piano stems and recomputes the melody, lyrics,
  chords and bass from the new stems, and a first separation lets the vocal and note stages that
  were skipped for lack of stems run. Re-running a stage that gives the same result (same model,
  same beats) does not ripple.
* **Skip-if-done.** Only invocations whose outputs are missing run, plus the later invocations of
  the same stage that read their output (`sections` reads `beats.json`, `key` reads
  `chords.json`), unless the stage is forced; a stage with nothing to do keeps its previous
  record. `score` always rebuilds (cheap). Separation counts as done when `separation.json` and
  its stems exist; missing stem peaks are recomputed in a fraction of a second instead of
  separating again.
* **Protocol.** stdout is parsed as JSON Lines: `progress` updates the stage (several invocations
  share the bar, e.g. "chords: 40 %"), `log` lines and stderr go to `logs/<stage>.log`, `result`
  ends a run, `error` becomes the stage's error. Non-JSON stdout lines are logged, not fatal. A
  non-zero exit reports the tool's error message or the last stderr line (e.g. the exception line
  of a traceback) plus the exit code or signal ("killed by SIGKILL (out of memory?)").
* **Validation.** Every result file is parsed strictly (NaN/Infinity rejected) and validated
  against `schema.py` before it is moved into `analysis/` or `stems/`; a crashed, cancelled or
  invalid run never leaves partial results. Separated stems are checked against the mix and
  conformed when needed (resampled, upmixed, converted to PCM16, padded or trimmed to exactly the
  mix's sample count; the fix is logged). Stems that a different model no longer produces are
  removed together with their peaks, spectrogram and `notes.<part>.json`.
* **Progressive score.** After every analysis stage that produced files, `score.json` is rebuilt
  and `stages.score` is set to `done` with a new `finished_at` and a message such as
  "Updated after harmony · 1 warning"; the frontend reloads the score on that change.
* **Timeouts.** Before a tool prints anything it may wait up to `OVERTONE_STARTUP_TIMEOUT_S`
  (that covers waiting for the ML lock, syncing the env and loading the model); after 3 s of
  silence the stage says "waiting to start (another model may be running; models run one at a
  time)". From its first output line it gets `base + per-second-of-audio` (e.g. separate 900 s +
  15 s/s, lyrics 600 s + 8 s/s, notes 300 s + 8 s/s per part), scaled by
  `OVERTONE_TIMEOUT_SCALE`. On timeout the whole process group gets SIGTERM, then SIGKILL after
  5 s. A tool that reports its `result` but is still running 60 s later (a thread pool that never
  shuts down, say) is stopped the same way and its validated results are kept.
* **Cancel** (`POST /cancel`, also used by `DELETE`) kills the running tool's whole process group
  (mlrun → lockf → uv → python → children) and drops queued work. A cancelled stage becomes
  `error: Cancelled`, or keeps `done` ("Re-run cancelled; kept the previous results") when results
  of an earlier run are still in place; stages that never started get their old record back. When
  the cancelled stages were re-running because the stems or the beat grid changed, their kept
  results say so: "Cancelled: kept earlier results that predate the current stems; re-run to
  update".
* **Song status.** `queued` / `processing` while a job is waiting / running; afterwards `ready`
  when the audio exists (individual stage errors are shown per stage) and `error` when ingest
  failed or was cancelled.
* **Restarts.** On startup, stages a crash left `running` become `error` ("Interrupted: the
  server stopped while this step was running") and are not retried automatically; the remaining
  pending stages are queued again (with their force flags, from `queue.json`). A graceful stop
  (Ctrl-C) puts the interrupted stage back to `pending` so it resumes on the next start.
* **Events.** Every state change is published: `{type:"song", song}` for transitions and
  `{type:"stage", song_id, stage, state}` for progress (at most ~7 per second per stage;
  song.json is written at most every 5 s for progress, immediately for transitions).

## API (`/api`, spec §5)

All errors are JSON `{"detail": "..."}`; unknown songs, stems, analyses and tiles are `404`.
OpenAPI docs: `/api/docs`.

| Route | Notes |
|---|---|
| `GET /health` | `{ok, version}` |
| `GET /songs` | newest first |
| `POST /songs` | multipart `file` (+ `quality` fast/best, `language` e.g. `en`; empty = auto) → `201 Song`, pipeline queued. Streamed straight to the SSD (never `$TMPDIR`); `413` over the size limit, `415` for unsupported or unreadable files, `422` for bad fields or a song shorter than 1 s / longer than the limit, `400` for an empty file or a missing `file` field |
| `GET /songs/{id}` | |
| `PATCH /songs/{id}` | `title`, `artist`, `options`, `overrides`; nested objects are **merged** (only the fields sent change). Title or overrides changes rebuild the score immediately |
| `DELETE /songs/{id}` | cancels its work, removes the folder → `204`, publishes `{type:"deleted", song_id}` |
| `POST /songs/{id}/process` | `{stages?, force?}`; empty body = whole pipeline |
| `POST /songs/{id}/cancel` | returns the song once the worker has let go (≤ 10 s) |
| `GET /events` | SSE, unnamed messages (`onmessage`); replays every song as a `song` event on connect, then live events; `: ping` every 15 s; `retry: 2000` |
| `GET /songs/{id}/audio/mix`, `/audio/stems/{stem}` | `audio/wav`, GET/HEAD, single and multi Range (`206`, `416`), ETag → `304`. A Range header with another unit or invalid syntax is ignored (`200`, whole file), as RFC 9110 §14.2 asks |
| `GET /songs/{id}/peaks/{name}` | `name` = `mix` or a stem; stems computed on first use |
| `GET /songs/{id}/spectrogram/{name}`, `/{i}.png` | see above; stems rendered on first use |
| `GET /songs/{id}/score` | `404` until the first build |
| `GET /songs/{id}/analysis/{name}` | `beats`, `sections`, `chords`, `key`, `melody`, `lyrics`, `notes.<part>`, `separation` |
| `GET /songs/{id}/export/{format}` | `midi`, `musicxml`, `chordpro` as attachments; `501` if an exporter is not implemented |
| `GET /system` | disk free/total, tools (+ ffmpeg/ffprobe), models (from `models/.overtone-setup.json`, else the tool's own folder: `models/<tool>/`, `models/separation/` for separate); sizes leave out AppleDouble `._*` files |

The built web app is served at `/` with SPA fallback to `index.html` (hashed `assets/` are cached
immutably); `/api/*` never falls through to it. Without a build, `/` explains how to build it.

## Tool setup (`scripts/setup.sh`)

For each project under `backend/tools/` (pipeline tools first, then any others): `uv sync`, then
`scripts/mlrun uv run --project … python -m overtone_<tool> setup --out .cache/setup/<tool>
--quality <best|fast>` (both qualities by default). The tool should report the model files it
downloaded or verified in its `result` event (`files`, absolute or relative to `models/`); they
are recorded in `models/.overtone-setup.json` and drive `GET /system` → `models`. Logs:
`.cache/setup/<tool>.log`. Ctrl-C stops the running setup command's whole process group (it runs
in its own session, so the terminal's signal never reaches it), so no download keeps the ML lock.
`--check` changes nothing and reports model status exactly as `GET /system` does: the record when
there is one, otherwise weights found in the tool's own folder ("not verified by setup").

## Tests

```sh
. scripts/env.sh && uv run --project backend pytest backend/tests -q -p no:cacheprovider --ignore=backend/tests/score
```

* `tests/fake_tools/` holds stdlib-only fake tools (`fakelib.py` + one thin `overtone_<tool>`
  package per tool) that speak the JSON-lines protocol and write schema-valid results. Environment
  variables switch them into failure modes (`FAKE_MODE[_<COMMAND>]` = `fail`, `crash`, `hang`,
  `silent`, `noresult`, `invalid`, `nan`, `garbage`, `wrongname`, `linger`), 4/6 stems, another
  separation model name, another beat period, wrong stem formats, and a silent start (like waiting
  for the ML lock).
* Tests run them with this interpreter (`tool_launcher="python"`, no ML lock). The same fakes also
  run through the real `uv` + `mlrun` launcher when copied into a tools folder with `uv` envs.
* `tmp_path` is redirected to `.cache/backend-tests/` (the internal disk is nearly full).

## exFAT notes

macOS stores extended attributes of every new file in an AppleDouble twin (`._name`), so each
file costs two 1 MB clusters, and `shutil.rmtree` fails when the twin vanishes with its file;
`util.rmtree` tolerates that. Everything here ignores `._*` and dotfiles when listing folders.

## Licences

This module downloads and runs no model weights itself. The magma palette is a polynomial fit of
matplotlib's magma colormap (CC0, Nathaniel Smith and Stéfan van der Walt); the fit's coefficients
were published by Matt Zucker. Tool and model licences are listed in the tools' READMEs and the
research brief.
