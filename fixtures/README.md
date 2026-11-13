# Test fixtures

Realistic test audio with exact ground truth for every Overtone module.

| Path | What | Tracked |
|---|---|---|
| `fixtures/synth_pop/` | Fixture A: 57 s pop song, 4/4, 96 BPM, G major, six stems | yes |
| `fixtures/synth_waltz/` | Fixture B: 29.6 s waltz, 3/4, 126 BPM, D minor, one-beat pickup, four stems | yes |
| `fixtures/generate.py` | composes, renders and mixes both fixtures; writes the ground truth | yes |
| `fixtures/test_fixtures.py` | validates everything below (pytest) | yes |
| `fixtures/real_songs.json` | three Creative Commons songs with vocals: sources, licences, sha256 | yes |
| `scripts/fetch-test-songs.sh` | downloads and verifies the real songs into `data/test-songs/` | yes |
| `data/test-songs/` | the real songs, their lyrics and timings, a 30 s excerpt | no (git-ignored) |
| `models/soundfonts/` | `MuseScore_General.sf3` (renders the fixtures) | no (git-ignored) |

Each synthetic fixture folder holds:

```
mix.flac              44.1 kHz, stereo, 16-bit FLAC, peak -1 dBFS
stems/<stem>.flac     same format; canonical names, only the stems present
song.mid              the composition (type-1 MIDI: conductor track + one track per stem)
truth.json            ground truth, in seconds from the start of mix.flac
```

**The stems add up to the mix exactly**: `mix = sum(stems)` sample for sample (the residual is 0, not just small). Stems are stereo and sample-aligned with the mix, so they can stand in for a perfect separation.

On this exFAT volume macOS writes `._*` AppleDouble files next to every file. Never glob `stems/*`: take stem names from `truth.json["stems"]`, or skip names that start with `._`.

## Fixture A: `synth_pop`

"Synth Pop (Overtone fixture A)", 57.0 s: a 0.5 s lead-in of silence, 22 bars of music (0.5–55.5 s), then 1.5 s of release and reverb tail.

| Section | Bars | Time (s) | Chords (one per bar) | What plays |
|---|---|---|---|---|
| Intro | 1–4 | 0.5–10.5 | G Em C D | piano broken chords + pad; bass, kick and quarter-note hats enter in bar 3; snare pickup |
| Verse | 5–12 | 10.5–30.5 | G Em C D G Em C D | vocal melody; full groove (hats build from quarters to eighths in bar 9); syncopated piano chords; snare fill |
| Chorus | 13–20 | 30.5–50.5 | C G D Em C G **D7** Em | higher vocal line; acoustic guitar strums (D D U U D U); driving eighth-note bass; crash on bar 13; tom fill |
| Outro | 21–22 | 50.5–55.5 | **Cmaj7** G | broken chords, then one held G chord with crash |

Harte labels: `G:maj`, `E:min`, `C:maj`, `D:maj`, `D:7`, `C:maj7`.

| Stem | General MIDI preset | Content |
|---|---|---|
| vocals | 53 Voice Oohs | strictly monophonic melody, G3–E5 (MIDI 55–76); eighths, quarters, syncopation; rests between phrases; vibrato on long notes and a small scoop into phrase starts |
| drums | Standard kit | kick, snare, closed/open hats, crash, toms |
| bass | 33 Fingered Bass | roots and fifths, one note at a time |
| guitar | 25 Steel String Guitar | open-chord strums in the chorus only; strings strummed low→high (down) and high→low (up), 7–9 ms apart |
| piano | 0 Grand Piano | broken chords (held as if pedalled), block chords, left-hand roots and octaves |
| other | 89 Warm Pad | sustained chords; tones shared by consecutive chords are held |

## Fixture B: `synth_waltz`

"Synth Waltz (Overtone fixture B)", 29.62 s: 0.5 s lead-in, a one-beat pickup (0.5 s), 19 bars (0.976–28.119 s), 1.5 s tail.

| Section | Bars | Chords |
|---|---|---|
| Verse (starts with the pickup) | 1–8 | Dm A7 Dm Gm C F A7 Dm |
| Verse | 9–16 | Dm A7 Dm Gm C F A7 Dm |
| Outro | 17–19 | Gm A7 Dm |

The pickup beat has melody only (chord `N`). Stems: vocals (53 Voice Oohs, A3–E5, breaths every four bars), drums (light: kick on 1, cross-stick on 2 and 3, crash on the last chord), bass (32 Acoustic Bass, root on 1 and fifth on 3), piano (left-hand root on 1, right-hand chord on 2 and 3).

## `truth.json`

All times are **seconds from the first sample of `mix.flac`** (floats, 6 decimals). MIDI numbers: 60 = middle C.

```jsonc
{
  "version": 1,                        // schema version of this file
  "title": "Synth Pop (Overtone fixture A)",
  "duration_s": 57.0,                  // = num_samples / sample_rate
  "num_samples": 2513700,              // frames in mix.flac and in every stem
  "sample_rate": 44100,
  "tempo_bpm": 96.0,                   // constant; beat spacing = 60 / tempo_bpm
  "time_signature": {"numerator": 4, "denominator": 4},
  "pickup_beats": 0,                   // beats before the first downbeat (fixture B: 1)
  "lead_in_s": 0.5,                    // silence before the first beat (beats[0] == lead_in_s)
  "key": {"tonic": "G", "mode": "major"},
  "beats": [0.5, 1.125, ...],          // every beat from the first (pickup) beat to the last beat of the last bar
  "downbeats": [0.5, 3.0, ...],        // first beat of every complete bar; == beats[pickup_beats::numerator]
  "sections": [{"start": 0.5, "end": 10.5, "label": "Intro"}, ...],
                                       // contiguous; start on bar lines (the first one at beats[0], so it
                                       // includes a pickup); the last ends at the end of the last bar
  "chords": [{"start": 0.0, "end": 0.5, "label": "N"}, {"start": 0.5, "end": 3.0, "label": "G:maj"}, ...],
                                       // Harte labels; cover 0..duration_s without gaps; "N" = no chord
                                       // (lead-in, pickup, tail); real chords start and end on bar lines;
                                       // repeated chords are merged
  "melody": [{"start": 10.82487, "end": 11.070312, "midi": 62}, ...],
                                       // the vocals stem; strictly monophonic (end <= next start)
  "parts": {                           // the other pitched stems, as performed
    "piano":  [{"start": 0.501302, "end": 2.963542, "midi": 43, "velocity": 69}, ...],
    "bass":   [...],                   // monophonic
    "guitar": [...],                   // fixture A only
    "other":  [...]                    // fixture A only (pad)
  },
  "stems": ["vocals", "drums", "bass", "guitar", "piano", "other"],  // present stems, canonical order

  // Additional fields
  "midi_offset_s": 0.5,                // time in mix.flac = time in song.mid + midi_offset_s
  "instruments": {"vocals": {"program": 53, "preset": "Voice Oohs", "channel": 0}, ...},
  "levels": {                          // measured on the written files
    "mix": {"rms_dbfs": -19.95, "peak_dbfs": -1.0, "loudness_lufs": -17.62},
    "stems": {"vocals": {"rms_dbfs": ..., "peak_dbfs": ..., "loudness_lufs": ..., "gain_db": ...}, ...},
    "stems_sum_residual_rms": 0.0
  },
  "generator": {"script": "fixtures/generate.py", "soundfont": "MuseScore_General.sf3",
                "soundfont_sha256": "...", "fluidsynth": "2.6.2", "render_latency_samples": 105}
}
```

How exact the truth is:

- **Beats, downbeats, sections and chord boundaries** are the exact metrical grid (constant tempo).
- **Notes** (`melody`, `parts`) are the MIDI note-on/note-off times *as performed*: the generator humanises timing (piano/bass ~5 ms, vocals ~10 ms, drums ~3 ms standard deviation) and velocity, so notes sit a few ms off the grid like a real performance. A quantiser should snap them back to the grid.
- **Audio alignment**: FluidSynth starts each voice 65–129 samples after its MIDI event (it works in 64-sample blocks). The generator measures this delay for each fixture and shifts every stem by the median, so audio onsets match the truth to about ±1 ms. A soft attack can stay below one 16-bit step for a few ms, so the first non-zero sample may come slightly later. `test_fixtures.py` checks that each stem is silent until its first note and starts sounding within 6 ms of it.
- **Pitch**: `midi` is the note's centre. The vocals add vibrato (±28 cents, 5.5 Hz, after 0.18 s) on notes of 0.45 s or longer, and a −30 cent scoop (30 ms time constant) into the first note of each phrase. The SoundFont's Voice Oohs is in tune to about ±2 cents.
- **Note ends** are note-offs; instruments keep ringing through their release and reverb.

Suggested tolerances when testing a tool against these fixtures: tempo within 1 %; beats and downbeats within 70 ms (standard F-measure window); key exact; chord labels compared at the triad level (`D:7` → D major), plus sevenths when the tool supports them; melody notes matched with a 50 ms onset window and exact MIDI pitch.

### Levels

The parts are balanced like a real song with gated K-weighted loudness (BS.1770), relative to the vocals: drums −1.5 LU, bass −3, piano −6, guitar −7, pad −11 (fixture B: piano −4, bass −5, drums −11). The sum is then peak-normalised to −1 dBFS and the same gain is applied to every stem. Each stem is quantised to 16 bits, and the mix is written as the integer sum of the quantised stems, so the sum is exact.

| synth_pop | RMS dBFS | peak dBFS | loudness LUFS |
|---|---|---|---|
| mix | −19.95 | −1.00 | −17.62 |
| vocals | −25.40 | −10.61 | −20.98 |
| drums | −25.06 | −2.67 | −22.48 |
| bass | −26.24 | −12.50 | −23.98 |
| guitar | −34.99 | −12.32 | −27.98 (chorus only) |
| piano | −29.63 | −10.39 | −26.98 |
| other | −34.26 | −18.79 | −31.98 |

| synth_waltz | RMS dBFS | peak dBFS | loudness LUFS |
|---|---|---|---|
| mix | −17.09 | −1.00 | −14.88 |
| vocals | −20.01 | −6.76 | −17.29 |
| drums | −30.60 | −5.85 | −28.29 |
| bass | −23.35 | −9.63 | −22.29 |
| piano | −24.07 | −5.75 | −21.29 |

### `song.mid`

A type-1 MIDI file at 960 ticks per quarter note. Track 0 holds the tempo, time and key signatures, a `marker` per section and a `text` event per chord (Harte label). Tracks 1 onward are named after the stems; drums are on channel 10. MIDI tick 0 is the start of a complete bar, so in fixture B the pickup sits on beat 3 of an otherwise empty MIDI bar 0 and every MIDI bar line is a real bar line. Convert times with `t_mix = t_midi + midi_offset_s` (A: +0.5 s; B: −0.452 s). The note lists in `truth.json` are exactly the notes in `song.mid`.

## Regenerating

Prerequisites (one-off):

```sh
brew install fluid-synth            # FluidSynth 2.6.x command line (LGPL-2.1), small
mkdir -p models/soundfonts
curl -fL -o models/soundfonts/MuseScore_General.sf3 \
  https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf3
# sha256 5b85b6c2c61d10b2b91cddd41efcce7b25cd31c8271d511c73afafbef20b6fa3 (v0.2.0, 39.9 MB)
```

Then, from the project root:

```sh
. scripts/env.sh && uv run --project backend python fixtures/generate.py   # both fixtures, about 30 s
uv run --project backend python fixtures/generate.py --only synth_waltz      # one fixture
```

It needs only numpy, scipy, soundfile and mido from the backend environment. The output is byte-for-byte deterministic for a given FluidSynth version and SoundFont (seeded humanisation, float rendering without dither, quantisation done by the script). To edit a song, change the chord charts, melody strings (`"D4:0.5 r1"` = D4 for half a beat, then a one-beat rest) or arrangement code in `compose_synth_pop` / `compose_synth_waltz`, regenerate, and run the tests.

## Validating

```sh
. scripts/env.sh && uv run --project backend pytest fixtures/test_fixtures.py -v -s
OVERTONE_FIXTURE_REGEN=1 uv run --project backend pytest fixtures/test_fixtures.py -k deterministic   # re-render and compare bytes
```

The tests check formats and durations; that the stems sum to the mix (residual RMS < 1e-3, and in fact 0); the mix peak (−1 dBFS); that the lead-in is silent; that every stem starts on its first ground-truth note; that vocal energy rises at each phrase start; that beat spacing matches the tempo; downbeats every N beats; that chords start and end on bar lines and cover the file; section lengths; that the melody is monophonic and in range; that the note lists equal `song.mid`; the folder size; and that the real songs and excerpt are present with matching sha256. With `-s` they print RMS and peak per stem.

## Real songs (`real_songs.json`, `data/test-songs/`)

```sh
scripts/fetch-test-songs.sh           # download what is missing, verify sha256, build derived files
scripts/fetch-test-songs.sh --check   # verify only
scripts/fetch-test-songs.sh --force   # download and rebuild everything
```

| slug | Song | Length | Style | Licence | Lyrics and timings |
|---|---|---|---|---|---|
| `let_it_in` | Josh Woodward, "Let It In" (album *Ashes*, 2010) | 4:02 | folk-pop singer-songwriter, male vocal | CC BY 4.0 | lyrics from the artist's page |
| `feel_stripped` | Cortéz, "Feel (Stripped)" (*Stripped - EP*, 2017) | 4:01 | stripped-back pop/R&B, male vocal | CC BY 3.0 | Jam-ALT lyrics + line and word timings |
| `is_it_right` | Lower Loveday, "Is It Right?" (single, 2018) | 3:00 | indie pop-rock, full band, male vocal | CC BY-SA 3.0 | Jam-ALT lyrics + line and word timings |

Files in `data/test-songs/`:

- `<slug>.mp3`: the recording, exactly as published (sha256 in the manifest).
- `<slug>.lyrics.txt`: reference lyrics. For the Jamendo songs these are the Jam-ALT lyrics (revised for transcription benchmarks, with punctuation and casing), so use them for word error rate. For `let_it_in` they are taken from the schema.org data on the artist's song page.
- `<slug>.timings.json`: `{"lines": [{start, end, text}], "words": [{start, end, text}]}` in seconds from the start of the recording. Lines come from Jam-ALT. Words come from JamendoLyrics (lower-cased, normalised words of the original lyrics) and suit alignment tests. Jamendo songs only.
- `excerpt_30s.wav`: 30.000 s (1,323,000 samples, 16-bit, 44.1 kHz, stereo) of "Is It Right?" from 42.3 s. It contains the first chorus: 6 complete lines and about 50 sung words over a full band, at commercial loudness (RMS −11 dBFS).
- `excerpt_30s.json`: the lines and words inside the excerpt, in excerpt time.

Sources (verified 2026-11-12):

- **Let It In**: <https://archive.org/details/JoshWoodward-Ashes> (archive.org `licenseurl` CC BY 4.0). The artist's page <https://www.joshwoodward.com/song/LetItIn> states "This work is licensed under a Creative Commons Attribution 4.0 License". Download: `https://archive.org/download/JoshWoodward-Ashes/JoshWoodward-Ashes-01-LetItIn.mp3` (archive.org sha1 matches).
- **Feel (Stripped)**: <https://www.jamendo.com/track/1481500/feel-stripped> shows the CC BY badge on the page and in its download dialog. Audio comes from the Jam-ALT dataset at a pinned revision (same file as JamendoLyrics).
- **Is It Right?**: <https://www.jamendo.com/track/1559614/is-it-right> shows the CC BY and SA badges.
- Jamendo does not print the licence version on the page. All 4,126 Jamendo tracks released in the same weeks carry `creativecommons.org/licenses/*/3.0` in the Jamendo API metadata archived by the JamendoMaxCaps dataset, so the version is recorded as 3.0.

## Licences and attribution

**SoundFont.** `MuseScore_General.sf3` v0.2.0, from the official MuseScore download (ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/), MIT licence. Its licence asks for these acknowledgements in derivative works:
FluidR3 (original version) by Frank Wen, Copyright (c) 2000-02, 2008; mono conversion (FluidR3Mono) by Michael Cowgill, Copyright (c) 2014-17; adaptation for MuseScore_General.sf2 by S. Christian Collins, Copyright (c) 2018-19; Temple Blocks instrument provided by Ethan Winer, Copyright (c) 2002; Drumline Cymbals provided by Michael Schorsch, Copyright (c) 2016. Distributed under the MIT licence; see `models/soundfonts/MuseScore_General_License.md`.

**FluidSynth** (LGPL-2.1) is used as an external command-line tool and is not distributed.

**Synthetic fixtures.** The songs, arrangements and recordings in `fixtures/synth_*` are original and were composed for Overtone's tests.

**Real songs.** They are not stored in the repository. Credit them wherever they are used or shown:

- Music: "Let It In" by Josh Woodward. Free download: https://www.joshwoodward.com/ (CC BY 4.0, https://creativecommons.org/licenses/by/4.0/)
- "Feel (Stripped)" by Cortéz (Ja'Cory Lavine), https://www.jamendo.com/track/1481500/feel-stripped (CC BY 3.0, https://creativecommons.org/licenses/by/3.0/)
- "Is It Right?" by Lower Loveday (written by Thomas Garbett; performed by Lower Loveday and Dave Draper), https://www.jamendo.com/track/1559614/is-it-right (CC BY-SA 3.0, https://creativecommons.org/licenses/by-sa/3.0/). Anything derived from it and shared, such as published stems, must also be CC BY-SA.

**Lyric and timing datasets.** JamendoLyrics (Stoller, Durand, Ewert; https://huggingface.co/datasets/jamendolyrics/jamendolyrics) and Jam-ALT (Cífka, Schreiber, Miner, Stöter; https://huggingface.co/datasets/jamendolyrics/jam-alt). Their code is MIT. The lyrics belong to each song and fall under that song's CC licence, as the JamendoLyrics LICENSE states for its `lyrics/` and `mp3/` folders.
