# Audio engine (`src/audio`)

The Web Audio engine behind playback, plus the **Playback**, **Mixer** and **Levels** panels
(`src/panels/{playbackFx,mixer,levels}`). Spec: `docs/spec.md` §7.3. Contract: `types.ts`
(`AudioEngine`, `EngineState`); singleton `engine` from `engine.ts`; React hooks in `hooks.ts`.

## What it does

- **Loads** the mix (`api.audioUrl(id, 'mix')`) and then the stems one at a time with
  `fetch` + `decodeAudioData`; `load()` resolves when the mix is playable. A new `load()`
  or `unload()` aborts outstanding downloads. A `seek()` made while the mix is still decoding is
  kept (clamped to the decoded duration). `addStems()` adds stems later (they join
  playback when decoded; switching *to* stems waits until all requested stems are decoded).
- **Sources**: `'mix'` or `'stems'` (sum of stems through per-stem fader → mute/solo gate,
  DAW rules: any solo silences non-soloed stems, mute wins over solo; Alt-click solo is
  exclusive in the mixer). The Mix strip has its own fader/mute (`setStem('mix', …)`).
- **Speed 0.5–1.5× (pitch kept) and transpose ±12** via Signalsmith Stretch. At speed 1 and
  transpose 0 the decoded buffers play directly (bit-exact, cheapest); every switch between
  the two paths is a 20 ms crossfade at a sample-exact context time.
- **The clock**: `getTime()` = song position *audible now*. Every transport/playback change
  commits a segment `{ctx, song, rate, loop}` to a timeline at the context time it becomes
  audible, and the graph is scheduled from those same segments; `getTime()` evaluates the
  timeline at the audible context time (`getOutputTimestamp`, interpolated, clamped to
  `currentTime`, never decreasing). Seeks/pause/stop jump immediately (the clock holds at the
  target until the new audio is heard). `pause()` holds at the position being *rendered*
  (`getRenderedTime()`, about output latency × speed ahead of `getTime()` while playing), so the
  clock jumps forward by that much on pause; practice wait mode pauses on `getRenderedTime()`.
  Pure math in `clock.ts`, unit-tested.
- **Transport**: loops (`setLoop` + `setLoopEnabled`; playback starting before the loop end
  wraps, after it plays on; `play()` from before an enabled loop rolls into it, which practice
  mode uses as a pre-roll, and from past it starts at the loop start; looping on without a range
  loops the whole song), seek while playing, `stop()` returns to where playback started, the end
  of the song stops (and the next `play()` starts from 0).
- **Metronome**: clicks on the beat grid (`setBeatGrid`), accented downbeats, scheduled
  sample-accurately by a lookahead scheduler (25 ms tick in a Worker, 300 ms window) through
  the timeline, so they follow speed changes and loop wraps. **Count-in** (`countInBars`)
  plays from a stopped state, phase-aligned to the song's beats (starting on beat 3 counts
  "3 4 1 2"), independent of the metronome on/off switch.
- **Guide tone**: sine + triangle with an envelope and a low-pass, playing `setGuideNotes()`,
  transposed with `transpose`, following speed and loops. A note sounding through a speed,
  transpose, loop or source change carries on (its release moves, a transposition steps its
  pitch) instead of being released and re-attacked; seeks and loop wraps re-attack.
- **Metering**: `getMasterMeter()` / `getStemMeter(name)` (post-fader, pre-mute) — peak and
  RMS per channel from AnalyserNodes, computed on demand (cached for 8 ms). The Levels and
  Mixer meters read them only while on screen (a docked panel in a background tab stays
  mounted, so each meter checks every frame).
- **Commands** (registered in `src/shell/commands.ts` when the engine loads, see
  `commands.ts`): Space play/pause · Stop · Home/End · ←/→ nudge 1 s (Shift 5 s) · L loop
  (uses the editor selection; while looping, a new selection moves the loop) · `[`/`]` speed
  −/+5 % · ⌥↑/⌥↓ transpose · K metronome · G guide tone.
- Master volume, metronome and guide settings are remembered per browser (localStorage).

## Design notes

- **One multichannel stretcher per source.** All stems go through *one* Signalsmith node
  (2 channels per stem): one time map and one STFT frame grid keep the stems sample-aligned
  by construction and phase-coherent with each other. The mix has its own 2-channel node.
  Both use the same configuration (120 ms block, 30 ms hop, computation spread across the
  hop) so their latency (150 ms) and transient timing match.
- The stretcher is prepared lazily (first speed/transpose change, `state.preparing`): the
  decoded PCM is copied into one array per channel and transferred to the worklet.
- **signalsmith-stretch 1.3.2 quirks worked around** (`stretch.ts`):
  1. its processor throws (`offset is out of bounds`) when reading across several appended
     input buffers → upload exactly one buffer per channel;
  2. `schedule({outputTime})` with a future time deletes the entry playing now → never pass
     `outputTime`; keep at most one pending entry (the mirror in `StretchGroup` follows the
     processor's rules exactly).
- Times are quantised to sample frames; direct voices crossfade at loop wraps (no clicks).
- `engine.debug` exposes taps and the plan for tests (not part of the contract).

## Measured (Apple M4, Chrome 157, headless, 48 kHz context)

| Check | Result |
|---|---|
| Clock rate at 0.75× / 1× / 1.25× (least squares vs wall clock) | 0.7500 / 1.0000 / 1.2500, monotonic |
| Marker impulse vs clock, direct (stems, mix, master) | 0 samples |
| Stems vs each other (cross-correlation), direct and stretched | 0 samples |
| Stems vs mix, direct | 0 samples |
| Marker vs clock, stretched (click located on the high-passed signal) | within ±4.3 ms over repeated runs (phase-vocoder smear; the time map itself is exact, see loop period). A raw-peak search can lock onto a bass note under the smeared click (up to ~15 ms seen) |
| Seek heard after (lead + device output latency) | direct 40 ms + latency, stretched 210 ms + latency; the clock follows Chrome's reported latency (30 ms and 176 ms both seen on this Mac) |
| Loop period through the audio, direct / stretched 1.25× | exact / ±0.02 ms |
| Metronome clicks vs beat grid (1×, 0.75×, across loop wraps) | 0.04 ms (2 samples) |
| Transpose +3 / +12 (vocals stem pitch) | +0.4 % / +0.2 % |
| Renderer CPU (% of one core), quiet machine: idle · stems direct · stems stretched 0.75× · +3 st | 3.4 · 9.7 · 19.8 · 17.5 |
| Same under heavy load from other jobs (load average 13–30; threads on efficiency cores) | 5.6–7.8 · 14–28 · 25–33 · 29–44 |
| Output underruns (`AudioContext.playbackStats`), every scenario, even under that load | 0 |
| 12-channel stretcher alone, offline | 7.3–7.7× real time (≈13–14 % of a core) on a quiet machine |

Memory: decoded audio is float32 (≈92 MB per 4-minute stereo track at 48 kHz); a stretcher
holds its own copy (6 stems ≈ 550 MB for 4 minutes). Groups are kept for quick switching.

## Tests

```sh
. scripts/env.sh && cd frontend
npx vitest run src/audio src/panels/levels src/panels/mixer src/panels/playbackFx
# e2e in real Chrome (Vite dev server on the audio port; tests use src/audio/testing/harness.html):
# (src/audio/testing/vite.e2e.config.ts = the project config without HMR or file watching, so edits
#  elsewhere in the tree cannot hot-reload the page mid-test)
npx vite --config src/audio/testing/vite.e2e.config.ts --host 127.0.0.1 --port 5182 --strictPort &
OVERTONE_URL=http://127.0.0.1:5182 npx playwright test e2e/audio-engine.spec.ts e2e/audio-panels.spec.ts
OVERTONE_URL=http://127.0.0.1:5182 npx playwright test e2e/audio-perf.spec.ts   # CPU numbers
```

`testing/fixtures.ts` synthesizes a 6-stem song with sample-exact marker impulses;
`testing/e2e.ts` serves it through `page.route` and records engine taps frame-exactly with
a recorder worklet; `testing/fakeEngine.ts` is an in-memory `AudioEngine` for component tests;
`testing/fakeAudio.ts` is a deterministic fake Web Audio context (time moves only when a test
advances it) plus a stand-in Signalsmith node that applies the library's own `schedule()` rules,
used by `engine.webaudio.test.ts` and `stretch.test.ts` to test scheduling logic without Chrome;
`testing/harness.html` shows the engine and the three panels without the app shell.

## Licences

- **signalsmith-stretch** 1.3.2 (Geraint Luff / Signalsmith Audio) — MIT. Lazy-loaded chunk.
- No model weights are used by this module.
