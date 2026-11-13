# Score builder and exports (`backend/overtone/score`)

Turns the raw tool outputs of a song (`analysis/*.json`, spec §4.2) into the smart lead sheet
(`score.json`, spec §4.3) and exports it as MIDI, MusicXML and ChordPro (spec §6).

```python
from overtone.score import build_score, to_midi, to_musicxml, to_chordpro
score = build_score(song_dir, song)        # never raises on bad/missing analysis files
midi: bytes = to_midi(score)
xml: str = to_musicxml(score)
chordpro: str = to_chordpro(score)
```

Debug CLI (prints a summary; `--out` writes `score.json`, `score.mid`, `score.musicxml`, `score.chordpro`):

```sh
. scripts/env.sh && uv run --project backend python -m overtone.score data/songs/<id> [--out .cache/score-out]
```

No model weights are used. Dependencies: numpy, mido (MIT), pyphen (GPL/LGPL/MPL tri-licence, hyphenation
dictionaries from LibreOffice), all already in the backend env.

## Files

| File | Step |
|---|---|
| `inputs.py` | load tool outputs: strict schema, then a lenient pass that drops unknown keys and bad items (with a warning); stage-aware "missing file" warnings; duration from `song.json`, else the `audio.wav` header, else the stems, else the last event |
| `grid.py` | beats → bars (step 1) |
| `timemap.py` | seconds ↔ ticks, a port of `frontend/src/score/timemap.ts` (cross-checked against it under Node in the tests) |
| `quantize.py` | 16th grid, per-beat 8th-triplet choice |
| `keys.py` | key (step 2) |
| `chords.py` | chords (step 3) |
| `melody.py` | melody (step 4) |
| `lyrics.py` | lyrics, syllables, edits (step 5) |
| `parts.py` | piano/guitar/bass/other (step 6) |
| `sections.py` | sections (step 7) |
| `builder.py` | orchestration, sources, warnings (step 8) |
| `invariants.py` | the §4.3 guarantees as a checker (run on every build and in the tests) |
| `midi_export.py`, `musicxml_export.py`, `chordpro_export.py` | exports |
| `theory.py` | note names, keys, Harte/display chord parsing, chord naming and spelling |

## Behaviour

**Grid.** Beats are cleaned against a *local* median interval (robust to drift): beats closer than 40 ms
merge, spurious beats (interval < 0.6× local median) are removed (a removed downbeat moves to its neighbour),
missed beats (interval > 1.5×) are filled evenly. `tempo_multiplier` 2 inserts midpoints; 0.5 keeps the parity
with most downbeats. Meter = most common beats between downbeats, folded into 2..7 (8 → 4); after halving a
2-beat result becomes 4; 6 beats is 6/8 when the beat rate is ≥ 120 BPM, otherwise 3/4. `beats_per_bar`
overrides. The bar phase maximises agreement with detected downbeats (after halving, judged on the old bar
length, since every other old downbeat is mid-bar by design), then `downbeat_shift` moves bar lines that many
beats later. The grid extends forward past the end of the file at the last tempo, and backward only to reach
music (melody, part notes, sustained chords) that starts more than ¼ beat before the first detected beat, by
just enough beats that the onset is within ¼ beat of the grid. A chord segment that starts at the very top of
the file is not evidence (chord tools label the pre-beat frames with the first chord). Beats before the first
bar line form the pickup bar (bar 0, `pickup: true`). Silence before the first beat is pre-roll and gets no
bar, so bar 1 is the music's first downbeat (the MIDI export adds a lead-in for it). No beats → a steady
120 BPM grid (× multiplier) from the first music onset, with a warning. `tempo_bpm` is the median beat rate
(beats of the denominator unit: eighths in 6/8).

**Key.** `key.json` is the prior. Duration-weighted pitch-class histograms of chords (root doubled) and melody
are correlated with Krumhansl–Kessler profiles. The detector is overruled only when the evidence beats its key
by 0.15 (0.09 if the detector listed the evidence key as an alternative) and its confidence is < 0.6; a
relative major/minor swap needs the other tonic chord to dominate (1.5×) and confidence < 0.8. The user
override wins. Keys are respelled to ≤ 6 accidentals where possible (C# → Db, A# minor → Bb minor).

**Chords.** Harte labels (full grammar incl. intervals, omissions, `/3`-style bass degrees) or display symbols.
In beats: repeats merge, gaps < 1 beat close, larger gaps become no-chord; raw blips < ½ beat are removed
(their time split between neighbours); boundaries snap to beats, to the "and" only within ±0.15 beat of it;
chords shorter than a beat after snapping are absorbed by the previous chord. Leading/trailing no-chord is
dropped; internal no-chord ≥ 1 bar becomes `N.C.` (`root: null`, `quality: "N"`), shorter is the previous
chord ringing on. Roots are spelled by scale degree in the key (bII, bIII, #IV, bVI, bVII in major; raised
6th/7th and Picardy 3rd in minor), but a root on B#/E#/Cb/Fb only where the key's own scale has it (E#dim in F#
major, Cb in Gb major; an F-minor chord in G# minor reads `Fm`, not `E#m`). Slash basses are spelled by interval
from the root (`G#7/B#` in C# minor). `quality` uses the spec vocabulary
(`maj min dim aug sus2 sus4 5 6 min6 7 maj7 min7 minmaj7 dim7 hdim7 aug7 7sus4 add9 9 maj9 min9 11 13 7b9 …`,
unmatched sets become e.g. `7(b9,#9)`; unknown typed suffixes keep their text with `quality: "other"`).
`simple` is the triad: maj/min/dim/aug families (sus, 5, 6, 7, 9 … → major; m7b5, dim7 → dim). Chord times are
the snapped grid times. `chord_edits` snap to the nearest half beat (like detected chords, so an edit placed
from a click can never make an off-grid chord), then replace the chord at that tick, or split the chord
containing it, or fill a gap up to the next chord; edits are respelled for the key.

**Melody.** Confidence floor 0.3; MIDI 28..100; cents = mean f0 deviation over the note (octave-folded, glides
ignored), else `pitch − midi`. Same-pitch fragments separated by < 35 ms merge unless a lyric word starts there.
Notes < ½ sixteenth (min 40 ms) are dropped. A note ≥ 10 semitones away from *both* neighbours (same direction)
moves by octaves (and by an octave + fifth when that turns an out-of-key note into an in-key one) to within a
fifth of them; in-key candidates win. Onsets snap to 16ths, or 8th triplets in beats where the onsets fit them
much better (≥ 2 discriminating onsets, or 1 in a song with triplet feel). Colliding onsets push the later
note one step or keep the stronger. Gaps < 180 ticks or < 0.12 s are consonants (the note is extended);
ends snap with a +¼-step bias (releases come early); each note is cut at the next onset; every note ≥ one step.
`start_s`/`end_s` are as sung.

**Lyrics.** Lines follow transcription segments, split at pauses > max(0.8 s, 1.5 beats), after `. ! ? ;`
and at section starts; 1–2-word segments join a neighbour. A line longer than 12 words is split where the
phrase breaks best (after a comma/colon/semicolon or at the longest pause, near the middle; recursively), never
at a fixed word count. At a section start a phrase goes to one side: a *pickup* (≤ 4 words starting a phrase
within 2 beats before the bar line and running into the section, "There's | something…") opens the new
section's line; an *overhang* (the last ≤ 4 words of a phrase landing within 2 beats after the bar line, "…I
don't wanna | play") stays with the old one. A phrase break is a new transcription segment or a pause ≥ 0.3 s
(ASR segments abut, so a zero gap is not a join). The ASR's constant timing offset (median word-start →
nearest-onset distance) is removed, then a monotonic DP aligns words to runs of notes (costs: onset distance,
notes running past the word, skipped notes 0.35, word without notes 0.6). Multi-note words are split with
pyphen (`left=1, right=2`; vowel-less pieces merged); a vowel-group fallback (hiatus, silent e) is used only
when pyphen leaves the word whole. Hyphenated words split at their hyphens first ("Oh-", "oh-", "oh"; "well-",
"known": one hyphen, never "well--"). Syllables go to the first notes, `-` marks continuation, extra notes get
`_`. Aligned words take their notes' times and tick; others keep their ASR times corrected by the measured
offset, with a 16th-snapped tick kept in singing order between their neighbours. `lyric_edits` replace a note's
syllable and rebuild the affected words (edits on unworded notes join the nearest line).

**Parts.** Same quantizer per part; a pitch never overlaps itself; the bass keeps the lowest of simultaneous
notes unless it is < 40 % as loud as the loudest, and is cut at the next onset. Pedal is ignored.

**Sections.** Boundaries snap to the nearest bar line; sections are contiguous and cover all bars. Tool labels
that name functions (`verse`, `chorus`, `pre-chorus`, `bridge`, `intro`, `outro`, `inst`, `solo` …) are used.
Otherwise sections cluster by repeated tool labels, else by per-beat chord sequences (≥ 70 % equal, similar
length). Functional names need a sung cluster that repeats. Chorus = the repeated sung cluster with the most
repetition of words *and* music: occurrences × lyric repetition (mean over occurrences of the best Jaccard with
another occurrence, ≥ 0.45, so alternating chorus halves still count), × 0.8 when the cluster opens the singing;
without lyric evidence, the most repeated sung cluster. A verse sung again verbatim (da capo) therefore cannot
beat a chorus heard four times. Other repeated sung clusters are verse material (one always followed by the
chorus is the Pre-Chorus); a one-off sung section is verse material before the second chorus (verse 2 often
gets new segment labels) and a Bridge after it (Outro when it ends the song); non-vocal sections are Intro /
Instrumental / Outro by position. Consecutive sections with the same inferred name merge (segmenters cut a
16-bar verse or a double chorus in two). Without that evidence, letters A, B, C by first appearance (never
merged, so AABA stays visible); tool-given names merge only for Intro/Outro/Instrumental. Verses are numbered
when there are several.

**Warnings** cover missing/failed stages (including instrument transcription), schema problems, unsteady or
drifting beats, downbeats that don't fit
one grid, unusual tempo (½×/2× hint), extrapolated grid, key disagreement or uncertainty, low chord confidence,
dropped/low-confidence vocal notes, octave fixes, unmatched or low-confidence lyrics, ignored edits.

## Exports

* **MIDI**: type 1, 480 ppq. **MIDI time is audio time** (drop the file and the song into a DAW at 0:00 and
  they line up): silence before bar 0 becomes a lead-in of whole bars in the song's meter (as many as fit at the
  song's tempo, at least one), so MIDI tick = lead-in + score tick; a grid that starts before 0 s (a recovered
  pickup) is compressed up to its first beat after 0 s. Conductor: title, time signatures (lead-in in the song's
  meter, a pickup gets its own short signature so DAW bar lines match), key signature, one tempo event per beat
  with error diffusion (every beat within 1 µs of its `beats_s` time), section markers. Tracks: Melody (Voice
  Oohs, lyric meta events), Chords (block chords C3–B4 plus the bass an octave below, symbol text events), then
  each part.
* **MusicXML 4.0** partwise lead sheet (one "Voice" part): key, time, clef (treble-8vb for low melodies),
  metronome, rehearsal marks and double bar lines per section, notes split at bar lines with ties and written
  by metric position (incl. 8th-quarter-8th syncopation; in 6/8, 9/8 and 12/8 grouped by the dotted-quarter
  pulse, so nothing straddles the middle of a 6/8 bar), bracketed 8th-triplets, rests filling every measure
  (whole-measure rests), `<harmony>` with kind/text/bass/degrees (`<offset>` when a chord changes during a held
  note), `<lyric>` with begin/middle/end/single and melisma `<extend>`, accidentals tracked per measure, the
  pickup as measure 0 `implicit="yes"`. Divisions are the coarsest that represent every duration.
* **ChordPro**: `{title} {key} {tempo} {time}`; `{start_of_chorus|bridge|verse: Label}` per section; a lyric
  line belongs to the section holding most of its words (a pickup line opens its section); chords inline before
  the syllable sung at the change (syllables cut from the word as written, so hyphens and punctuation stay); a
  change after a syllable starts goes on the next syllable when that one is as near, or when the syllable
  already carries the chord in force ("[A]There's [F]something"); chord-only lines for stretches of ≥ 1 bar
  without lyrics, four bars per line.

## Verification

```sh
. scripts/env.sh && uv run --project backend pytest backend/tests/score -q
```

* Golden tests on `fixtures/synth_pop` and `fixtures/synth_waltz` (truth → tool files): bars, meter, pickup,
  tempo, key, chord ticks, melody exactly as written; plus synthetic songs with lyrics, triplets, melismas,
  drift, jitter, ASR timing offsets, odd and compound meters, overrides and edits.
* `timemap.py` is compared with `frontend/src/score/timemap.ts` executed by Node (skipped without Node).
* MusicXML schema validation is opt-in: download `musicxml.xsd`, `xml.xsd`, `xlink.xsd` (MusicXML 4.0, from
  github.com/w3c/musicxml `schema/`), point the imports at the local files, then set
  `OVERTONE_MUSICXML_XSD=/path/musicxml.xsd`.
* Real songs end to end: the section, lyric-line, chord-spelling and pickup tests reproduce cases found by
  building two real songs from the real tool outputs (Beat This! + segmentation, ISMIR2019 chords + key,
  SwiftF0 melody, Whisper lyrics, Basic Pitch/Transkun notes). To repeat: put a song's tool outputs in
  `<dir>/analysis/` and run the debug CLI above with `--duration` (or a `song.json`).

## Known limitations

* One meter per song; a real 2/4 bar inside a 4/4 song shifts the bar lines after it (fix with downbeat shift).
* Quarter-note triplets (spanning two beats) and swing are quantized to 16ths.
* Chord/lyric edits are keyed by tick; changing the grid (tempo multiplier, downbeat shift, beats per bar)
  moves ticks, so earlier edits may land elsewhere. The grid can also change between progressive rebuilds when
  a later stage reveals music before the first detected beat (a recovered pickup).
* Section names are heuristics on the segmenter's clusters plus lyric repetition; they were checked on two real
  songs only. A verse whose two halves get different segment letters merges into one verse; two separate
  verses that the segmenter gives the same letter, back to back, also merge into one.
* Lyric lines and their sections: a line opening with a pickup starts up to 2 beats before its section's first
  bar. Consumers that place lines into sections should go by most of the line's words (as ChordPro does),
  not by the first word's tick.
* Renderer notes: alphaTab ignores `<harmony><bass>`, `<offset>`, `print-object="no"` on degrees and
  `root-step text=""` (shows "D" for D/F#, "CN.C."); MuseScore-class software reads them as intended.
