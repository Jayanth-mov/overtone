# Overtone ML tool: `vocals`

Vocal melody and lyrics for the pipeline stages `melody` and `lyrics` (spec
[`docs/spec.md`](../../../docs/spec.md) §3.1-3.3, §4.2). An isolated uv project, run as a
subprocess that speaks JSON Lines on stdout.

```
backend/tools/vocals/
  pyproject.toml, uv.lock     Python 3.12; swift-f0, onnxruntime, mlx-whisper (MLX), numpy, scipy, soundfile, soxr
  overtone_vocals/
    __main__.py   CLI: setup | melody | lyrics (errors become events, see exit codes below)
    protocol.py   JSON Lines on stdout; everything else (even C-level prints) goes to stderr
    audio.py      read any libsndfile format, mix to mono, resample (soxr), frame levels
    f0.py         SwiftF0 pitch track (16 ms frames)
    segment.py    our note segmenter (pitch DP + onset refinement + clean-up)
    melody.py     `melody` command -> melody.json
    vad.py        vocal activity from the vocals stem's energy; chunking for Whisper
    lyrics.py     `lyrics` command: Whisper large-v3-turbo on MLX -> lyrics.json
    textfilter.py hallucination / loop / annotation filters
    models.py     model download (pinned revision), SHA-256 verification, offline resolution
    evaluate.py   development: note F1 on the fixtures, WER and word timing on real songs
  tests/          pytest (fast unit tests; `-m slow` runs the models)
```

## Commands

```sh
. scripts/env.sh
cd backend/tools/vocals
"$OVERTONE_ROOT/scripts/mlrun" uv run python -m overtone_vocals setup  --out DIR [--quality fast|best|all]
"$OVERTONE_ROOT/scripts/mlrun" uv run python -m overtone_vocals melody --out DIR --input stems/vocals.wav
"$OVERTONE_ROOT/scripts/mlrun" uv run python -m overtone_vocals lyrics --out DIR --input stems/vocals.wav [--mix audio.wav]
                                                                   [--language en] [--source auto|vocals|mix|blend]
                                                                   [--blend-db 12] [--no-download]
```

Common options: `--device auto|mps|cpu` (Whisper only; SwiftF0 always runs on the CPU) and
`--models-dir` (default `$OVERTONE_MODELS_DIR`). Exit codes: 0 ok, 1 unexpected failure,
2 bad arguments, 3 unreadable input audio, 4 model weights unavailable, 5 compute device
unavailable, 130/143 interrupted/terminated. Every failure also ends with an
`{"event":"error"}` line.

| Command | Writes | Runtime on the M4 |
|---|---|---|
| `setup` | Whisper weights into `models/hf/hub/` (1.61 GB, pinned revision, SHA-256 checked once, recorded in `models/vocals/verified.json`); checks that SwiftF0 tracks a test tone | ~5 min download, then ~3-5 s; idempotent |
| `melody` | `melody.json` (`MelodyFile`) | 2-6 s for a 4-minute song (SwiftF0 1.7-6 s depending on CPU load, segmentation ~0.3 s) |
| `lyrics` | `lyrics.json` (`LyricsFile`) | ~38 s for a 4-minute song, cold (see the evaluation below) |

`setup` reports the Whisper snapshot folder as its model file. SwiftF0's ONNX model
(135 kB) ships inside the `swift-f0` wheel, so there is nothing to download for it.

### `melody.json`
- `f0`: `hop_s` 0.016, `t0_s` 0 (frame *i* is centred on *i* × 16 ms), `hz` = the cleaned
  pitch the notes were built from (octave jumps folded, tracker dropouts bridged), **0 where
  the segmenter judged the frame unvoiced**; `confidence` = SwiftF0's raw voicing
  confidence (>= 0.5 means voiced), so a consumer can apply its own threshold.
- `notes`: `start`/`end` in seconds, `pitch` = fractional MIDI (median of the note's own
  frames, transition frames excluded), `midi` = `pitch` rounded, `confidence` 0..1
  (voicing × pitch stability × level relative to the singing level × length).
  Notes never overlap and are in time order.

### `lyrics.json`
- `language`: `--language`, else detected by Whisper on the first 30 s of *singing* (not
  the start of the file, which is often an instrumental intro); `und` when the stem is
  silent and no language was given.
- `segments`: phrases as Whisper heard them, split at pauses over 1.2 s, with `words`
  (`start`, `end`, `text` with its punctuation, `confidence` = Whisper's word probability,
  halved for words with no vocal energy under them). Times are seconds in the song.

## Melody: how notes are found

SwiftF0 (frame pitch, voicing confidence and level every 16 ms) feeds our own segmenter
(`segment.py`; each step is unit-tested on synthetic contours):

1. **Voicing**: confident (>= 0.5) *and* within 30 dB of the singing level (the 95th
   percentile of voiced frames), because separated stems carry quiet bleed. Hysteresis keeps a
   phrase going through frames of moderate confidence (>= 0.3) when the pitch is continuous.
   Holes up to 50 ms are bridged when the pitch continues and the level does not dip more than
   6 dB (a tracker dropout, not a consonant).
2. **Octave jumps**: frames ~12 semitones away from the 0.4 s running median are folded back.
3. **Pitch segmentation**: within each voiced run, a Viterbi search over pitch levels on a
   10-cent grid minimises `sum(confidence × min(|pitch − level|, 2 st)) + 80 ms × (number of
   notes)`. The L1 cost makes each level the median of its frames, so **vibrato** (it oscillates
   around the centre) never pays for a split, while a new pitch must hold for about
   80 ms / interval to become a note.
4. **Onsets**: the new pitch only becomes measurable once the previous sound gives way, 30-80 ms
   after the syllable starts (measured on the fixtures: median 46-51 ms). Each boundary between
   different pitches moves back to the attack after a level valley shortly before it (the
   attack is where the level comes within 12 dB of the next peak), or, without a valley, to the
   start of the confidence dip of the hand-over.
5. **Re-attacks**: a note at the same pitch is split at a strong level rise out of a valley
   (>= 9.5 dB), or at a moderate one (>= 5 dB) where the voicing confidence also dips below
   0.5 (a **consonant**); tremolo moves only the level and is not split.
6. **Clean-up**: short pitch **slides** (<= 160 ms) fold into the note they lead into (a scoop:
   its start becomes the note's onset) or out of (a fall); a short note an octave away from
   neighbours on *both* sides is folded (a leap at a phrase edge is kept); same-pitch notes
   within 35 ms merge unless the second is a re-attack; each note ends where its level stays
   6 dB below its median (release and reverb tails); notes under 60 ms are dropped.

## Lyrics: hallucination guards

1. Vocal activity from the **vocals stem's energy** (40 ms RMS, active within 35 dB of the
   singing level, gaps under 0.3 s closed, 0.3 s padding, regions closer than 1 s merged).
   Only those regions are transcribed: they are packed into chunks of at most 28 s (one
   Whisper window) and **everything between regions is silenced**. (mlx-whisper's own
   `clip_timestamps` does not skip the gaps between clips, so the tool chunks itself.)
2. `condition_on_previous_text=False`; temperature fallback with the no-speech (0.6),
   log-probability (−1.0) and compression-ratio thresholds; Whisper's
   `hallucination_silence_threshold` (2 s). The compression-ratio threshold is 3.0 rather
   than 2.4: a chorus sung twice inside one window already scores ~2.5, and the fallback to
   sampling at temperature 1.0 is riskier than the repetition.
3. `textfilter.py` drops sound annotations (`[Music]`, `(upbeat music)`, `♪`; sung asides in
   parentheses are kept), caption credits ("Thanks for watching", "Subtitles by…", which
   never occur in lyrics), filler such as "Thank you." / "you" unless the stem shows singing
   under it, words sung into silence, improbable segments (log-prob < −1.5 and word
   probability < 0.25), back-to-back loops (more than 4 repeats of a word or 3 of a phrase;
   16 and 6 when every repeat is actually sung, i.e. lasts at least 80 ms with vocals under it,
   so "oh oh oh oh oh oh" over six notes survives), runs of squashed zero-length words, and a
   segment repeating the previous one over the same time span. Words Whisper split at a hyphen
   are joined again ("self-aware", "oh-oh-oh").

## Evaluation

Reproduce (from this folder, after `. scripts/env.sh`; `evaluate` needs the `dev` group):

```sh
uv run python -m overtone_vocals.evaluate melody --baseline          # fixtures, ~3 s
# real songs: scripts/fetch-test-songs.sh, then per song <s> a canonical audio.wav and its stems
#   ffmpeg -i data/test-songs/<s>.mp3 -ar 44100 -ac 2 -c:a pcm_s16le .cache/vocals/songs/<s>/audio.wav
#   separate tool: separate --quality best --input .../audio.wav --out .cache/vocals/songs/<s>/stems
"$OVERTONE_ROOT/scripts/mlrun" uv run python -m overtone_vocals.evaluate songs \
    --songs-dir "$OVERTONE_ROOT/.cache/vocals/songs" --out "$OVERTONE_ROOT/.cache/vocals/eval"
uv run python -m overtone_vocals.evaluate words --melody melody.json --timings data/test-songs/<s>.timings.json
```

**Melody on the synthetic fixtures** (ground-truth vocal stems, mir_eval transcription,
onset tolerance 50 ms, pitch tolerance 50 cents, offsets: 20 % of the note or 50 ms):

| Fixture | Notes (ref/est) | Note F1, onsets | Note F1, onsets + offsets | swift-f0's own `segment_notes`, onsets |
|---|---|---|---|---|
| synth_pop (57 s, 96 BPM, vibrato, scoops) | 68 / 68 | **1.000** | **0.853** | 0.552 |
| synth_waltz (30 s, 126 BPM) | 49 / 49 | **0.980** | **0.837** | 0.495 |

**Melody on real vocals** (separated stems; no note-level truth exists for these songs). Proxy:
every word starts on a note, so the share of JamendoLyrics word onsets that have a detected
note onset nearby is a recall estimate (words starting with an unvoiced consonant start
before the pitched part, and multi-note words are not counted, so this understates):

| Song | Notes | Words | Note onset within 50 / 100 / 200 ms of a word onset |
|---|---|---|---|
| excerpt_30s (Is It Right?, 30 s) | 72 | 50 | 0.72 / 0.84 / 0.96 |
| Is It Right? (180 s) | 321 | 212 | 0.57 / 0.79 / 0.95 |
| Feel (Stripped) (241 s, R&B, melismatic) | 459 | 355 | 0.34 / 0.63 / 0.89 |

Piano-roll renders of the real songs were also checked by eye: notes sit on the F0 plateaus,
vibrato stays one note, scoops join their note. Same-pitch syllables sung without any dip in
level or voicing (e.g. "a game I don't wanna" on one pitch) stay one note: the melody tool
cannot see the words; the score builder can split such notes at word starts (see requests).

**Lyrics** (word error rate after case/punctuation normalisation; stems from the separate
tool's BS-RoFormer SW; `seconds` = transcription time per song with the model loaded, on the
M4 GPU). References: Jam-ALT lyrics for the two Jamendo songs; for Let It In the artist's
published text, which lists each section once, expanded to the sung form (Verse 1, Chorus,
Verse 2, Chorus, Verse 1, Chorus; against the text as published the WER is meaningless,
~1.0, because every repeat counts as an insertion, while 106 of its 110 words are found).

| Song | `--source vocals` | `mix` | `blend` (default) | seconds (blend) |
|---|---|---|---|---|
| Is It Right? (180 s, full band) | 7.4 % | 10.2 % | **6.5 %** | 19 |
| Feel (Stripped) (241 s, sparse) | 11.5 % | **5.3 %** | 7.0 % | 31 |
| Let It In (242 s, folk-pop), as sung | **7.2 %** | 13.5 % | 13.0 % | 36 |
| all 779 reference words | 9.2 % | 8.9 % | **8.5 %** | |
| excerpt_30s (Is It Right?, 30 s) | | | 6.0 % | 7 |

The differences between the sources are small. `blend` (the stem plus the accompaniment
12 dB down) has the lowest pooled WER and is never the worst, so it is the default when
`--mix` is given: the stem alone loses quiet backing lines and answers (Feel: 30 deletions,
mostly the repeated "want from me" answers), the mix alone mishears words under loud guitars
(Is It Right?, Let It In). On Let It In, 17 of the blend's 27 unmatched words are the backing
"oh-oh-oh" vocalises and "ooh" ad-libs, which are sung but left out of the published text;
the rest are near-homophones ("let it end" for "let it in", "blood in the sun" for "crowding
the sun"; "massaging" for "messaging" on Is It Right?). The clean-up removed nothing on these songs: gating by vocal
activity leaves Whisper no silence or instrumental passage to invent text in. On the wordless
synthetic "ooh" vocal and on a piano stem passed as "vocals", the slow tests check that
(almost) nothing comes out.

Word timing (start of each matched word vs the JamendoLyrics word annotations): Whisper's
word starts are early by a median 106-120 ms on every song and source; 44-48 % are within
100 ms and 70-83 % within 300 ms. The score builder removes such constant offsets (it
calibrates word starts against note onsets) before attaching words to notes.

Runtime for a full song, cold start (process + model load + VAD + language detection +
transcription), Let It In, 241.6 s: **38 s** wall clock (Whisper load 3.2 s, transcription of the
178 s of singing 32.7 s, ~7x real time). Melody, same song: **2.4 s** (SwiftF0 1.7 s, 339 notes).

## Licences (personal, non-commercial build)

| Component | Licence | Notes |
|---|---|---|
| SwiftF0 (lars76/swift-f0 0.3.0, code and ONNX weights) | MIT | weights trained on research corpora (see the research brief) |
| Whisper large-v3-turbo weights (OpenAI), MLX conversion `mlx-community/whisper-large-v3-turbo` @ `a4aaeec` | MIT | |
| mlx-whisper 0.4.3, MLX | MIT | `torch` (listed by mlx-whisper, used only by its converter) is excluded |
| onnxruntime | MIT | |
| numba / llvmlite (mlx-whisper's word-timing DTW) | BSD-2 / BSD-2 + Apache-2.0 | |
| numpy, scipy, soundfile (libsndfile LGPL-2.1), soxr (LGPL-2.1) | BSD / LGPL | |
| mir_eval (dev only) | MIT | |

No non-commercial weights are used. Lyrics transcribed from commercial songs are still the
songs' lyrics (research brief §6).

## Tests

```sh
. scripts/env.sh && cd backend/tools/vocals
uv run pytest -q -m "not slow"          # unit + contract tests, ~10 s, no GPU
"$OVERTONE_ROOT/scripts/mlrun" uv run pytest -q   # everything; the slow tests run SwiftF0 and Whisper
```

The slow lyrics tests need `setup` (Whisper weights) and `scripts/fetch-test-songs.sh`; they
skip otherwise.

## Known issues

- **No note-level truth for real vocals.** The fixture voice is a synthetic "ooh" (no
  consonants); real-song accuracy is only estimated through the word-onset proxy above and by
  eye. Melismatic R&B (Feel) has the lowest proxy score.
- **Same-pitch syllables without a dip** in level or voicing stay one note (see above).
- **Note ends** are trimmed where the level falls 6 dB below the note's median, which also
  cuts a note sung with a strong decrescendo short.
- **Whisper word starts are ~110 ms early** (left for the score builder's calibration).
- **Language detection** uses the first 30 s of singing; a song that starts with a spoken or
  foreign-language intro can be mis-detected. Set `--language` (the song's `language` option)
  when it matters.
- **`uv sync` on this exFAT volume** can fail once with "RECORD file doesn't match wheel
  contents ... numba-*.data/scripts/._numba": macOS writes an AppleDouble file next to the
  wheel's script while uv installs it. Running `uv sync` again completes the install (the
  harmony tool, which also pulls numba via librosa, has the same race).
- `--device mps` only affects Whisper; SwiftF0 is a CPU ONNX model.
