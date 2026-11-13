# Editor panel

The centre of the workspace (spec §7.1–7.2): overview navigator, time ruler,
musical lanes, the stereo waveform + spectral display of the mix or the
multitrack stems, and the transport strip. No model weights are used.

## Files

| Path | What |
|---|---|
| `panels/editor/EditorPanel.tsx` | panel root: empty / preparing / ready states, layout, focus, pinch guard |
| `panels/editor/Timeline.tsx` | ruler + lanes canvas, playhead/selection/loop overlay, scrollbar, overview |
| `panels/editor/WaveformView.tsx` | waveform (dB scale) and spectral display (Hz scale), splitter |
| `panels/editor/MultitrackView.tsx` | stem tracks (M/S/volume → `engine.setStem`, meters with peak hold, clips) and the mix/master row |
| `panels/editor/TransportStrip.tsx` | timecode, transport, follow/snap, pipeline status, lanes, display modes, zoom |
| `panels/editor/editor.css` | styles (tokens only) |
| `panels/editor/dev/` | stand-alone harness page + Vite config (port 5183) for development and Playwright |
| `editor/coords.ts` | seconds ↔ px, zoom anchoring, clamping, scrolling, page-style follow (`FollowTracker`), snapping |
| `editor/peaks.ts` | peak pyramid (LOD) and per-column min/max |
| `editor/spectrogram.ts` | frequency scales (log/mel/linear), Hz ticks, tile maths |
| `editor/ruler.ts` | ruler ticks (clock or bars:beats) and the timecode text |
| `editor/lanes.ts` | header layout, hit-testing, label fitting, double-click targets |
| `editor/scoreData.ts` | spans, beat grid and musical clock derived once per `Score` |
| `editor/data.ts` | cached resources (peaks, spectrogram meta) with retry back-off; the tile store |
| `editor/viewSync.ts` | keeps `useView` on the selected song (even with the panel closed) |
| `editor/focus.ts` | keyboard focus on click; slider keys |
| `editor/canvasLayer.ts` | DPR-aware canvas redrawn only when invalidated |
| `editor/render/*` | canvas renderers |
| `editor/commands.ts` | View commands and loop helpers; installs the view sync |
| `editor/useTimelinePointer.ts`, `editor/follow.ts` | pointer/wheel interaction, follow-playhead |
| `editor/testing/*` | synthetic demo song, mock backend, Playwright helpers (tests only) |
| `state/view.ts` | the view store (below) |

## Rendering model

- Every canvas redraws only when something it shows changes (view window,
  data, toggles, size, DPR); idle and during playback the waveform, spectral
  and clip canvases do not redraw at all.
- The playhead, the overview playhead, the timecode and the meters move every
  frame via `subscribeFrame` by writing DOM styles/text directly (no React
  re-renders, no layout reads in the frame loop). The ruler/lanes canvas
  redraws only when the section, chord or word under the playhead changes.
- Waveforms are drawn per device-pixel column from a min/max pyramid (each
  level halves the bins); past the backend's resolution columns are
  interpolated.
- Spectral tiles are decoded at the resolution the zoom needs: full size, or
  4× / 16× narrower (full height) when zoomed out. A 2048 × 512 backend tile is
  4 MiB decoded; the whole-song view of a 4-minute song needs 3 MiB instead of
  48 MiB. The tile cache is bounded by decoded bytes (96 MiB), never evicting
  the tiles of the current draw; while a tile loads, another resolution of it
  is shown.
- Measured in Chrome at DPR 2 (real backend, real 2048 × 512 tiles, a
  4-minute song): continuous zoom from the whole song to 4 s and back, every
  canvas redrawn each frame, holds 60 fps (avg 16.7 ms, p95 16.8 ms).

## `useView` (src/state/view.ts)

Original fields and setters are unchanged. Added (all optional to use):
`duration` (seconds, 0 until known; views and selections are clamped to it),
`snap`, `splitRatio`, `setDuration`, `setSnap`, `setSplitRatio`,
`zoomBy(factor, anchor?)`, `zoomFull()`, `zoomToRange(range)`, `scrollBy(s)`,
`cycleSpectral()`, `toggleMode()`, `toggleTimeFormat()`, and the selector
`selectVisibleRange(state)`. Display preferences persist in localStorage
(`overtone.view.v1`). When the selected song changes, the view range and the
selection reset and `duration` becomes the new song's (editor/viewSync.ts,
installed with the editor's commands, so it keeps working when the panel is
closed). Setters do not notify when nothing changes, and `setDuration` keeps
the selection object when it is still valid.

## Interaction

Click seeks (and clears the selection); drag selects (edges snap to beats, Alt
bypasses); drag a selection edge to resize; Shift+click/drag extends;
double-click selects the section / chord / lyric of the lane under the cursor
(in the waveform: section, else chord, else bar). Ruler: click/drag scrubs.
Wheel/trackpad scrolls; ⌘/Ctrl+wheel and pinch zoom at the cursor (over the
dB/Hz scale or the track headers: at the nearest edge; a pinch anywhere in the
panel never zooms the page); dragging a selection past an edge auto-scrolls.
Overview: drag the window, drag its edges to zoom, click elsewhere to jump,
double-click for the whole song.

A click anywhere in the editor takes keyboard focus (from a text field in
another panel, for example), so `=`, `-`, `\`, `L`, Space act on it right away.
A focused volume slider keeps the arrow keys (they do not nudge the playhead).

Follow playhead (page-style): the view turns a page when the playhead runs off
the right edge, jumps off screen (seek, loop wrap), or playback starts while it
is off screen. When the user scrolls or zooms away from the playhead during
playback, the view stays where they put it until the playhead jumps.

Commands (category View): `view.zoomIn` `=`, `view.zoomOut` `-`,
`view.zoomFull` `\`, `view.zoomSelection`, `view.spectral.toggle` Shift+D
(off → split → only), `view.spectral.off|split|only`, `view.mode.toggle`,
`view.timeFormat.toggle`, `view.loopSelection` (L unless another module owns
L: the audio module's `transport.toggleLoop` does, and the editor delegates to
it), `view.followPlayhead`, `view.snap`, `view.selectAll`, `view.selectNone`,
`view.lane.sections|chords|beats|lyrics`. Keyboard zoom anchors at the mouse
when it is over the editor, else at the playhead when visible.

The timecode uses the same formatter as the Selection/View panel
(`shell/timefmt.formatPosition`) for bars:beats, so both always read the same.

## Backend expectations (checked against backend/overtone/media.py)

- Peaks (`GET /songs/{id}/peaks/{name}`): any `samples_per_bin` (the backend
  uses 256); values are `round_outward(sample × 128)` clipped to int8, so the
  editor divides by 128. Payloads whose header and bytes disagree are
  truncated to the bytes.
- Spectrogram (`GET /songs/{id}/spectrogram/{name}`): tile *i* starts at pixel
  `i × tile_width` of a strip drawn at `px_per_second`; the backend pads the
  last tile to full width (a narrower one also works); rows run from `f_max`
  (top) to `f_min` (bottom) on `scale`; tiles are already colour-mapped. Tile
  URLs get a `?v=` cache-busting query (the stage's finish time) that the
  backend ignores.
- A 404 means "not made yet" and is shown as a state, not an error. Other
  failures (network, 500) are retried with a back-off (2 s, 4 s … 1 min) while
  the data is on screen; failed tiles after 15 s.

## Tests

```sh
. scripts/env.sh && cd frontend
npx vitest run src/editor src/panels/editor
npx vite --config src/panels/editor/dev/vite.config.ts &          # http://127.0.0.1:5183/src/panels/editor/dev/harness.html
OVERTONE_URL=http://127.0.0.1:5183 npx playwright test e2e/editor-visual.spec.ts e2e/editor-interaction.spec.ts
```

`e2e/editor-app.spec.ts` drives the full app (`/`) with a mocked API; run it
against a production build (a dev server reloads the page whenever other
modules change). `e2e/editor-real-backend.spec.ts` imports a real song into the
real backend (with the backend's fake ML tools) and watches the editor fill in;
its header has the commands. Both can run against the backend serving the
build on port 5183. Screenshots land in `.cache/editor-shots/`.
