# Overtone

Turn any song into something you can play: Overtone splits a recording into stems, works out the beat, key, chords, melody, lyrics and instrument parts with local AI models, and writes it all into a time-aligned **smart lead sheet**. From that sheet it renders sheet music, chord charts with lyrics and guitar/bass tab, and you can pick an instrument, an easy, medium or full level, a key, a capo and your vocal range. **Practice mode** then listens while you sing (microphone), play piano (MIDI keyboard) or strum guitar chords (microphone), and scores your pitch and timing against the song as it plays.

Everything runs locally on this Mac. The workspace is a dark, dockable pro-audio layout: waveform and spectral editor, multitrack stems, mixer, meters, sheet, chords and lyrics, and practice panels.

> Personal, non-commercial build. Some model weights are non-commercial; see the licence flags in [docs/spec.md §3.3](docs/spec.md).

## Run it

**As a Mac app:** open **Overtone** from Applications, Launchpad or Spotlight. The app starts the engine itself, shows its progress, and stops the engine when you quit. Keep the SSD connected: the engine, models and song library live on it.

Build or rebuild the app with:

```bash
desktop/build-mac.sh     # installs /Applications/Overtone.app (see desktop/README.md)
```

**In Chrome instead:**

```bash
cd "/Volumes/Jayanth SSD/Etc/App"
./run.sh            # builds the web app if needed, serves http://127.0.0.1:8765 and opens Chrome
```

Then drag an audio file (mp3, wav, flac, m4a, ogg…) onto the **Files** panel or press **⌘I**. Stages fill in as they finish, so the beat grid appears first, then stems, chords, melody, lyrics and parts. A 3–4 minute song takes a few minutes at **best** quality.

- In a browser, use **Chrome**: practice mode needs Web MIDI and the microphone. The Mac app has both built in.
- First time on a new machine, or after deleting `models/`, run `scripts/setup.sh` to download and verify the model weights (about 3 GB). `scripts/setup.sh --check` shows what is installed.
- `./run.sh --no-open --port 8765 --data-dir DIR` for other options. `scripts/dev.sh` runs the Vite dev server with hot reload.

## Using it

| Where | What |
|---|---|
| **Files** | your library; import, status, re-run |
| **Editor** | waveform + magma spectrogram (Shift+D), or multitrack stems (toolbar); section, chord, beat and lyric lanes; click to seek, drag to select, L to loop |
| **Mixer / Playback** | per-stem faders, mute and solo (mute the vocals for karaoke); speed 0.5–1.5× with pitch kept; transpose ±12; metronome, guide tone, count-in |
| **Interpretation** | what you want to play (Voice, Piano, Guitar, Bass), Easy/Medium/Full, transpose, capo, "fit to my range" |
| **Sheet** | notation/tab for that interpretation, with a cursor that follows playback |
| **Chords & Lyrics** | chord chart over lyrics with chord diagrams; export ChordPro as shown |
| **Practice** | Sing, Piano (MIDI) or Guitar (mic); calibrate latency once; wait mode, loops, best scores |
| **Properties** | quick fixes when the AI gets it wrong: ½× / 2× tempo, shift the downbeat, set the key |

Shortcuts: Space play/stop · `[` `]` speed · ⌥↑/⌥↓ transpose playback · ⌥⇧↑/⌥⇧↓ transpose notation · Shift+L level · K metronome · ⇧P practice · ⌘K command palette · `?` all shortcuts.

Exports (File ▸ Export): MIDI (lines up with the recording), MusicXML lead sheet, ChordPro.

## What's inside

| Stage | Model |
|---|---|
| Stems | BS-RoFormer SW (6 stems) · Demucs htdemucs (fast) |
| Beats, bars, sections | Beat This! + our own structure segmentation |
| Chords, key | ISMIR2019 large-vocabulary chord model (or BTC) + key profiles |
| Melody | SwiftF0 + our own note segmenter |
| Lyrics | Whisper large-v3-turbo on MLX, word timings |
| Piano / guitar / bass parts | Transkun v2 · Basic Pitch |

- **Backend:** FastAPI in `backend/overtone`. Each ML tool is an isolated uv project in `backend/tools/<tool>`, run as a subprocess that speaks JSON Lines; only one model runs at a time.
- **Frontend:** React + TypeScript + Vite in `frontend/`, with alphaTab, Web Audio + Signalsmith Stretch, pitchy, tonal and dockview.

Docs:
- [docs/spec.md](docs/spec.md): the living spec (architecture, contracts, status, decision log)
- [docs/research-brief.md](docs/research-brief.md): why these models and libraries
- [docs/research.md](docs/research.md): the full landscape research
- [CLAUDE.md](CLAUDE.md): machine rules and every test command

## Tests

```bash
. scripts/env.sh
uv run --project backend pytest backend/tests -q                 # backend + score builder
cd frontend && npm run typecheck && npm test && npm run build    # frontend
```

Tool suites, e2e tests and fixture evaluation: see [CLAUDE.md](CLAUDE.md).

## Test songs

`data/test-songs/` holds three Creative Commons songs with lyrics and timings:
- "Let It In" (Josh Woodward, CC BY 4.0)
- "Feel (Stripped)" (Cortéz, CC BY 3.0)
- "Is It Right?" (Lower Loveday, CC BY-SA 3.0)

`fixtures/` holds two synthetic songs rendered from MIDI with exact ground truth.
