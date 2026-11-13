# Song → Notes → Practice: Landscape & Build Research

*Researched 2026-11-12. Method: 7 parallel research areas, each checked by an independent fact-checker against primary sources (GitHub, Hugging Face, arXiv, official product pages, App Store, court records). A completeness critic followed, then 3 follow-up deep dives (18 agents total). The fact-checkers caught and corrected 77 errors, mostly license details. GitHub numbers come straight from the GitHub API on 2026-11-12. Raw findings with every source URL are in [`research-data/findings.json`](research-data/findings.json), and repo stats are in [`research-data/github-stats.md`](research-data/github-stats.md).*

---

## TL;DR

1. **No single product does the whole thing yet.** As of Nov 2026, nothing takes *any* song, splits it into parts, turns it into readable notation for different instruments with simplified or detailed options, and then gives live feedback while you play or sing. The closest are:
   - **Songscription + Anything Piano**: any song becomes sheet music or tabs, with live right/wrong-note feedback. But feedback is piano-only, on iOS only, and shown on a piano roll, not notation.
   - **La Touche Musicale**: a similar loop, also centered on piano.
   - **Klangio**: the widest range of notation outputs, but no practice mode.
   - **Moises**: stems, chords and lyrics, but no note-level output and no feedback.
   
   No commercial app gives live **guitar or voice** feedback on a song you upload.
2. **We can build it.** The hard part is not hearing the notes. It is turning them into *readable, playable* charts. Pitch detection is good. Reviewers criticize commercial tools for wrong meter and bar placement, rhythm quantization, hand and string assignment, and vocal melodies.
3. **Open source covers every stage.** That includes separation, note transcription, lead sheets, vocal pitch, notation rendering, playback and arranging. On the M4 Mac, a personal build can use the strongest 2026 models today.
4. **The catch is licensing, not technology.** The strongest models are non-commercial or unlicensed: MuScriptor, SheetSage2, Etude, and most RoFormer separation checkpoints. That is fine for a personal project. A paid product needs paid APIs, licensed data or our own trained models, plus a lawyer.
5. **Central design idea: one time-aligned "smart lead sheet".** It holds the beat grid, key, chords, sections, melody with lyrics, and the notes for each instrument. Every "interpretation" (level, instrument, transpose/capo) is a deterministic transform of it, and practice mode grades the user against it.
6. **Practice feedback works if we *verify the notes we expect* instead of transcribing the player from scratch.**
   - A MIDI keyboard gives exact results.
   - Voice and single notes through the mic are reliable.
   - Guitar chords through the mic work at chord level but not string level.
   - Use headphones and a "minus-one" mix (the user's part muted).
7. **Shipped product rules:** take song input by upload only. Keep outputs private by default. Lyrics need a license.

---

## 1. Does an app like this already exist?

### 1.1 Landscape

| Product | Any song? | Stems | Notes / sheet / tabs | Interpretation options | Live feedback on your playing | Platform · price | Biggest gap |
|---|---|---|---|---|---|---|---|
| **Songscription** (web) + **Anything Piano** (iOS, Jul 2026) | ✅ upload or link | isolates internally, no stem export | ✅ sheet, tabs (std tuning), MIDI, MusicXML, Guitar Pro, lead sheets | 5 piano difficulty levels, transpose | ✅ **piano only**, mic or MIDI, piano-roll view | Web; iOS (Pro $19.99–24.99/mo) | No guitar/voice feedback; no notation in practice; non-piano models "beta" |
| **La Touche Musicale** (PianoConvert + 10 other "Convert" apps + PianoGo) | ✅ YouTube/audio | – | ✅ PDF/MIDI/MusicXML; piano, guitar, vocals, band, drums, violin… | Transcription vs Arrangement mode | ✅ piano via MIDI/mic, falling notes. Unclear whether feedback works on imported songs | Web/iOS/Android; €9–29/mo | Piano-centric; falling notes, not notation |
| **Klangio** (Piano2Notes, Guitar2Tabs, Sing2Notes, Melody Scanner, Transcription Studio) | ✅ | ✅ via API | ✅ broadest: PDF, MIDI, MusicXML, LilyPond, Guitar Pro; vocals with lyrics | Easy / Intermediate / Full | ❌ | Separate subscription per instrument app; API $99–499/mo | No practice mode; accuracy complaints (Trustpilot 4.1, 18% 1-star) |
| **Moises** | ✅ | ✅ up to 27 stem types | ❌ chords only (no melody or notes); chord-chart export (MusicXML/iReal Pro) | Easy/Medium/Advanced chords, capo, transpose, key/BPM, lyrics | ❌ | All platforms; $5.99–29.99/mo | No note-level output, no feedback |
| **Songsterr AI tabs** | ✅ | – | ✅ guitar/bass/drum tabs (Plus: 50 AI tabs/mo) | – | ❌ | Web/apps | Wrong positions, missed palm mutes/slides, confused by multiple guitars (heise) |
| **Chordify / Chord ai / Capo** | ✅ | Chord ai: yes | chords (Capo: some tabs) | simplify, capo, transpose | ❌ | Various | Chords only |
| **Yousician · Simply Piano/Guitar/Sing · Rocksmith+ · flowkey · Tonestro · Smule · UG Practice Mode** | ❌ curated or licensed catalog only | – | their own arrangements | difficulty levels | ✅ (Tonestro: 13 instruments incl. winds and brass) | Subscriptions | Can't use your own songs |
| **Logic Pro / Ableton Live 12.3 / FL Studio** | ✅ | ✅ (Logic: 6 stems incl. guitar and piano, on-device) | Logic: Chord ID; Ableton: audio→MIDI | – | ❌ | DAWs | Production tools, not practice |
| **Soundslice** | your own scores | – | notation/tab synced to real audio/video | loop, slow-down, transpose | ❌ | Web; embeddable ($100/mo for first 200 users) | No AI transcription, but the reference UX for "practice from notation synced to the recording" |

Recently gone: Riffstation (Fender), Vanido, Songs2See (closed 2025-01-01), and Samplab (assets bought by Apple; shut down Sept 2026).

**DIY exception for singing:** the open-source **UltraSinger** turns any song into an UltraStar karaoke file with pitched notes and lyrics, and **UltraStar Deluxe / UltraStar Play** then score your singing pitch. It is not a polished app, but it proves the loop.

### 1.2 What users complain about
1. **Readability, not pitch.** Ethan Hein (MusicRadar, Dec 2025) found Songscription's pitches and durations "extremely accurate", but the metrical placement was off by an eighth note, which made the output useless until fixed. heise found Songsterr AI tabs misplace positions and miss techniques. Common failures:
   - meter and downbeats
   - triplets and swing
   - which hand plays what
   - string and fret choice
   - lead vs backing vocals
2. **Price stacking.** Free tiers are 20–30-second previews. Users end up paying for 2–3 subscriptions: stems (Moises), notation (Songscription/Klangio) and practice (Yousician).
3. **Catalog limits** in the practice apps.
4. **No vendor publishes accuracy numbers.** We'll need our own benchmark.

### 1.3 The gap (our opening)
The opening is one app that does all three steps:
- **Any song in.**
- **A readable, instrument-specific chart out**, simplified or detailed: piano levels, capo-aware guitar charts and tabs, and a singable vocal line with lyrics in the singer's range.
- **Live practice feedback** for **voice and guitar** as well as piano, shown on **real notation synced to the original recording**.

---

## 2. Can we build it?

**Yes. As a personal project on this M4 Mac (32 GB), every piece exists today.** A commercial product is also feasible, but licensing has to be solved first (§4–5).

### 2.1 What's solid today
| Task | State of the art (open source) |
|---|---|
| Remove vocals / make an instrumental | ~11 dB vocal SDR (excellent) |
| Bass and drum stems | ~14 dB (good) |
| Guitar / piano stems | ~8–9 / ~7–8 dB (usable hints, not clean) |
| Solo piano → notes | Transkun v2: **98.3 %** onset F1, 93.5 % with offsets (MAESTRO) |
| Beats on pop | F1 ~89 (GTZAN) to ~96 (pop sets); downbeats ~78 |
| Singing/single-note pitch | solved: SwiftF0 runs ~180× real time on one CPU core |
| Chords (held-out pop) | 76–80 % major/minor, 64–69 % with sevenths |
| Lyrics transcription | ~26 % WER off-the-shelf (Qwen3-ASR); best research pipeline 14.7 % |
| Notation display, tabs, playback, slow-down | mature libraries |

### 2.2 What's genuinely hard (where our effort goes)
1. **Notes → readable sheet music.** Meter, downbeats, quantization, voices, hands and pitch spelling are the #1 reason AI charts disappoint. This is our core engineering problem.
2. **Vocal melody → singable notes.** Backing vocals bleed through separation, and vibrato, slides and melisma make note boundaries ambiguous. Best singing-note models score only ~0.47–0.49 COnPOff on real pop, and the good ones are non-commercial.
3. **Dense full-band mixes.** The best open multi-instrument model reaches ~48 F1 on real music, against ~22 for the previous best. So separate first, then run a specialist per instrument.
4. **Guitar tabs.** Choosing strings and frets, and catching techniques, is hard. End-to-end audio→tab is ~54 % F1. Transcribe the pitch first, then run a fingering algorithm.
5. **Live polyphonic feedback through a mic.** Open transcription is research-grade (128–320 ms latency, lower accuracy). It becomes workable as *verification of expected notes* (§3.8).
6. **Licensing for a commercial launch** (§4–5).

### 2.3 Key design: the "smart lead sheet"
One internal, time-aligned score is the heart of the app. It holds:
- the beat/bar grid and tempo map
- key and meter
- sections (verse/chorus)
- chord symbols
- melody notes with lyric syllables
- notes for each instrument, with confidence values

Everything else derives from it:
- **Interpretations** are deterministic transforms: easy/medium/full, piano/guitar/voice/other instrument, transpose/capo. Switching is instant and explainable.
- **Practice mode** grades against the same score, timed by our own playback clock.
- **Models are swappable** behind it. That matters because the best model changes month to month and licenses differ.
- **Exports**: MusicXML (sheet music), alphaTex/Guitar Pro (tabs), a ChordPro-like format (chords + lyrics), MIDI (synth/practice).

---

## 3. Pipeline and the best open-source building blocks

```
 audio file ─► [1 Separate stems] ─► [2 Grid: beats/downbeats/tempo · key · sections · chords]
                   │
                   ├─ vocals ───────► [3 Melody: pitch → notes · lyrics]────────────┐
                   ├─ piano/guitar/bass/drums ─► [4 Notes per instrument]───────────┤
                   │                                                                ▼
                   │                                   [5 Quantize → SMART LEAD SHEET]
                   │                                                                │
                   │                               [6 Interpretation: level · instrument · key/capo]
                   ▼                                                                ▼
   instrumental / minus-one mix ─► [7 Playback: slow-down · loop] ◄──► [7 Display: sheet · tabs · chords+lyrics]
                                                     │
                                [8 Practice: mic/MIDI → verify expected notes → score]
```

**License legend:**
- 🟢 Permissive code *and* weights, safe for a product.
- 🟡 Permissive label, but trained on non-commercial or research data. Fine personally; ask a lawyer before selling.
- 🔴 Non-commercial or unlicensed weights, or GPL/AGPL code. Personal use only, or isolate it.

### 3.1 Stem separation (vocal removal, stems)
| Pick | What it is | Quality / speed | License |
|---|---|---|---|
| **[python-audio-separator](https://github.com/nomadkaraoke/python-audio-separator)** | Python/CLI runner for the UVR model zoo, supports Apple MPS | v0.48.0 (Oct 2026) | 🟢 MIT code (models vary) |
| **BS-RoFormer SW** (6-stem) | vocals/bass/drums/guitar/piano/other; best open guitar and piano stems | vocals 11.30 dB, guitar 9.05, piano 7.83 (MVSEP); 3:44 song in ~3 min on a MacBook Air (Core ML) | 🔴 weights provenance "unknown" |
| **Mel-Band RoFormer "Kim"** / viperx BS-RoFormer | vocal/instrumental split | ~10.9–11.0 dB vocals | 🔴 license tag changed from unknown to GPL to MIT; training data undisclosed |
| **BS PolarFormer** (via [MSST](https://github.com/ZFTurbo/Music-Source-Separation-Training) releases) | compact vocal model | 11.00 dB at 102 MB fp16; good for web or iPhone | 🔴 no weights license stated |
| **MVSep Mega 53 Stems** (MSST release) | 53 stems: acoustic vs electric guitar, keys/organ/synth, lead vs backing vocals… | guitar 8.25, piano 6.85; needs 16 GB+ | 🔴 not stated |
| **[Demucs v4](https://github.com/adefossez/demucs)** (htdemucs) | classic 4/6-stem model; fastest and most portable (MLX, Core ML, ONNX/WebGPU, Rust) | ~8–9 dB vocals. M4 Max: 120 s of audio in ~1 s (MLX) or ~3 s (MPS); M4 Pro ~47 s per 3-min song (htdemucs_ft). 6-stem piano unusable (2.2 dB) | 🟡 MIT code; author says the weights license is "not clear". Meta repo archived Jan 2025; fork v4.1.0 Jul 2026, maintenance only |
| **[ZFTurbo MSST](https://github.com/ZFTurbo/Music-Source-Separation-Training)** | train/eval framework that hosts most new open models | very active (Nov 2026) | 🟢 MIT code |
| **[Ultimate Vocal Remover](https://github.com/Anjok07/ultimatevocalremovergui)** | desktop GUI for trying all of the above | 27k★; UVR6 "nearing completion" | 🟢 MIT |
| *Commercial* | **AudioShake** (says its models are trained on licensed data; guitar, piano and lead/backing stems; on-device SDK for iOS/Android/macOS), **Music.AI** ($0.07/min per stem), LALAL.AI. **Spleeter** is 🟢 MIT, older and weaker, but has a long commercial track record | | |

- ⚠️ **Patent:** US 12,542,148 (Lemon Inc./ByteDance, granted 2026-02-03, active, runs to ~2044) covers band-split transformer separation, the RoFormer family. Irrelevant for a personal project; get a freedom-to-operate review before selling a product that ships RoFormers.
- ⚠️ **MVSEP** (hosted service) disclosed a breach in Oct 2026 that exposed API keys and uploads. Don't route users' audio there.
- Choose separation by what the next step needs, not by SDR alone: RoFormers distort drum attacks more than SCNet, and Demucs distorts dynamics more than RoFormers.

### 3.2 Rhythm grid, key, chords, structure
| Pick | What it is | Notes | License |
|---|---|---|---|
| **[Beat This!](https://github.com/CPJKU/beat_this)** (CPJKU) | beats, downbeats, tempo map | F1 89 GTZAN, ~96 pop; v1.1.0 supports MPS; 8 MB "small" model for devices | 🟢 MIT code + weights |
| **[SheetSage2](https://huggingface.co/m-a-p/SheetSage2)** (m-a-p, Oct 2026) | **one model → whole lead sheet**: beats, downbeats, key, chords, sections, vocal and instrumental melody, as ABC + MIDI | Best score on 12 of 15 benchmark pairs (9 of 12 against specialists); vocal melody F1 82.5 vs 62.7 for v1. Limits: 16th-note grid, single tempo, no extended chords | 🔴 CC BY-NC 4.0. Ideal for the personal prototype and as the **accuracy target** |
| **[ISMIR-2019 large-vocabulary chords](https://github.com/music-x-lab/ISMIR2019-Large-Vocabulary-Chord-Recognition)** | chords incl. 7ths, inversions | 76.4 % maj/min, 64.2 % sevenths (MIREX, held-out Billboard) | 🟢 MIT (last commit 2024) |
| **[ChordFormer](https://github.com/mwaseemrandhawa/ChordFormer)** | newest chord model (MIREX 2026 baseline) | 80.0 % / 69.0 % | 🔴 code public but no license file |
| **[BTC](https://github.com/jayg996/BTC-ISMIR19)** | chord transformer (ensemble partner) | from 2020 | 🟢 MIT |
| **[All-In-One (allin1)](https://github.com/mir-aidj/all-in-one)** | intro/verse/chorus/bridge + beats | 2023–24; may need a fork for current PyTorch | 🟢 MIT |
| Key detection | **K10 key CNN** ([jhurliman/jams](https://github.com/jhurliman/jams)), or our own estimator from librosa chroma plus chord/melody histograms | K10 scored 74.6 vs 50.5 for the profile baseline at MIREX 2026, but it is a 1-star repo trained on EDM, weak on jazz | 🟢 MIT |
| Avoid in a product | madmom models (🔴 CC BY-NC-SA), Essentia (🔴 AGPL + NC models), Chordino (GPL), S-KEY (NC weights) | | |

Tips:
- Default to simplified chords.
- Decode chords beat-synchronously and spell them by key.
- Make chords one-tap editable.
- Smooth the tempo map, because half/double-tempo and 6/8-vs-3/4 errors break notation.

### 3.3 Vocal melody and lyrics (the "sing it" feature)
| Pick | What it is | Notes | License |
|---|---|---|---|
| **[SwiftF0](https://github.com/lars76/swift-f0)** | vocal pitch (F0) | Best on the noisy pitch benchmark: 0.781 vs RMVPE 0.768, CREPE 0.689. 14k params, ~180× real time on one core, runs in the browser via ONNX | 🟢 MIT |
| **[RMVPE](https://github.com/Dream-High/RMVPE)** | robust vocal pitch inside mixes; second opinion and octave check | | 🟢 Apache code / MIT weights |
| **[PESTO v2](https://github.com/SonyCSLParis/pesto)** (Sony CSL) | streaming pitch under 10 ms, for the live needle | | 🟡 LGPL (keep it as a replaceable module) |
| Singing → notes | **[GAME/SOME](https://github.com/openvpi/GAME)** (openvpi) and **ROSVOT** are the best specialists. **YourMT3+** transcribes vocals from the mix with Apache-2.0 weights | | 🔴 GAME/SOME weights CC BY-NC-SA; ROSVOT unlicensed |
| **Our own note segmenter** | HMM over SwiftF0 pitch + onsets + lyric syllables + beat grid + key prior | the licensable route; custom work should focus here | 🟢 |
| **[Qwen3-ASR + Qwen3-ForcedAligner](https://github.com/QwenLM/Qwen3-ASR)** | lyrics transcription + word timing | beat Whisper large-v3 at MIREX 2026 (25.9 % vs 28.6 % WER on Jam-ALT) | 🟢 Apache-2.0 |
| **[WhisperX](https://github.com/m-bain/whisperX)** | lyrics + alignment (fallback) | CPU-only on macOS | 🟢 BSD-2 / MIT weights |
| **[UltraSinger](https://github.com/rakuri255/UltraSinger)** | **working open template:** song → Demucs → WhisperX → SwiftF0 → key-quantized notes → UltraStar/MIDI/sheet | the sing-along pipeline almost exactly | 🟢 MIT |

### 3.4 Instrument notes (audio → MIDI)
| Target | Personal-build pick | Product-safer pick | Notes |
|---|---|---|---|
| **Piano** | **[Transkun v2](https://github.com/Yujia-Yan/Transkun)** (98.3 % / 93.5 % F1) | Transkun (weights ship as MIT) or **[Kong piano_transcription_inference](https://github.com/qiuqiangkong/piano_transcription_inference)** (CC BY 4.0 checkpoint, pedal output). Both 🟡 because trained on MAESTRO (CC BY-NC-SA) | Aria-AMT handles messy recordings better but has NC weights |
| **Multi-instrument / full mix** | **[MuScriptor](https://github.com/muscriptor/muscriptor)** (Kyutai × Mirelo, Jul 2026): ~48 F1 on real music vs ~22 for YourMT3+. Runs on Mac via [muscriptor.cpp](https://github.com/DamRsn/muscriptor.cpp) (Metal); MusicXML export | **[YourMT3+](https://github.com/mimbres/YourMT3)** (Apache weights; GPL code, so keep it server-side), or the **Mirelo Audio-to-MIDI Pro API** (MuScriptor's commercial successor, ≈ $0.53–0.84 per song) | 🔴 MuScriptor weights CC BY-NC, and its terms forbid transcribing music you don't have rights to |
| **Guitar** | guitar stem → YourMT3+ or Basic Pitch → fingering engine (tuttut) | same | end-to-end audio→tab is still ~54 % F1 |
| **Bass** | bass stem → Basic Pitch, cross-checked against YourMT3+ | Basic Pitch | add octave sanity checks |
| **Drums** | YourMT3+ drum track; ADTOF (personal use) | YourMT3+ | detail beyond 5 drum classes is hard |
| **Light / browser / phone** | **[Basic Pitch](https://github.com/spotify/basic-pitch)** (Spotify): Core ML, ONNX, TF.js builds | 🟢 Apache code + weights | much less accurate (~71 % vs 95 % note F1 on piano); last release Aug 2024, so fork or vendor it |
| Skip | Omnizart (incompatible with ARM Macs), Magenta (main repo archived Jan 2026; MT3 superseded), audio-LLMs (Gemini/GPT/Qwen-Omni hear pitch unreliably) | | |

### 3.5 Notes → readable score (the real differentiator)
- **Our own beat-grid quantizer** on top of Beat This!. "Detailed" uses a 16th + triplet grid; "simplified" uses an 8th/quarter grid with note merging.
- **[partitura](https://github.com/CPJKU/partitura)** (🟢 Apache) handles key, pitch spelling and voice separation. **[music21](https://github.com/cuthbertLab/music21)** (🟢 BSD) handles transposition, instrument ranges, chord symbols and MusicXML output.
- Plan for note-duration cleanup (pedal, legato, minimum lengths). Offsets lag onsets in every model.
- Upgrades to evaluate:
  - **[Rubato](https://github.com/nctamer/rubato-transcription)** (NeurIPS 2026): piano audio → MusicXML directly, beat all 24 cascades tested. 🔴 AGPL.
  - **[MIDI2ScoreTransformer](https://github.com/TimFelixBeyer/MIDI2ScoreTransformer)**: about half MuseScore's notation errors. No license.
  - **PM2S** (MIT).
- **MuseScore 4.7 CLI** (GPL; run it as a separate server process) for print PDFs and an "Open in MuseScore" export.

### 3.6 Interpretation engine (easy/medium/full · instrument · key/capo)
Start **rule-based and deterministic** from the smart lead sheet. Two reasons:
- In the research, rule baselines still beat ML on playability.
- Every strong ML arranger is non-commercial.

| Instrument | Easy | Medium | Full |
|---|---|---|---|
| Piano | melody in five-finger position + left-hand roots | melody + broken chords / closest-inversion triads | fuller harmony + style patterns (ballad arpeggios, pop eighths) + pedal |
| Guitar | open shapes + automatic capo choice | barre & 7th chords + strum patterns | transcribed extensions + riff/melody tab |
| Voice / other | melody transposed into the singer's or instrument's range, simplified rhythm, lyrics attached | | |

- **Building blocks** (all 🟢 MIT/BSD/Apache):
  - **music21**, **partitura**
  - **[tonal](https://github.com/tonaljs/tonal)**: chord parsing, simplify, transpose
  - **[chords-db](https://github.com/tombatossals/chords-db)** + **[svguitar](https://github.com/omnibrain/svguitar)**: chord diagrams
  - **[tuttut](https://github.com/natecdr/tuttut)**/tutts: MIDI→tab via Viterbi. Use ≥0.0.7, and vendor it since it is a tiny project.
  - **[PianoPlayer](https://github.com/marcomusy/pianoplayer)**: fingering + effort score
  - **RubricNet**: explainable difficulty descriptors
- **Capo suggestion** is a cheap search: for capo 0–7, score each chord shape's difficulty, weight by duration, and prefer lower frets.
- **Difficulty levels** should be defined by checkable constraints (notes per beat, hand span, range, max fret, barres) and verified on every output. Fine-grained difficulty estimation is unsolved (~40 % on 9 levels).
- **ML upgrades later:**
  - **[Etude](https://github.com/Xiugapurin/Etude)**: best AI piano covers, rated 3.50/5 vs 3.92 for human arrangers. 🔴 CC BY-NC-SA, but the author invites commercial inquiries.
  - Pop2Piano: in Hugging Face transformers, no license.
  - PiCoGen2: NC.
- **Clean data for training our own:**
  - **[PDMX](https://github.com/pnlong/PDMX)**: 250k+ public-domain MusicXML scores, CC BY 4.0
  - GuitarSet and Slakh2100: CC BY 4.0
  - OpenEWLD lead sheets
- **LLMs:** good at turning "easy jazzy ukulele version, lower key" into engine settings, bad at writing the notes themselves.

### 3.7 Display and playback
| Pick | Use | License / caveats |
|---|---|---|
| **[alphaTab](https://github.com/CoderLine/alphaTab)** | notation + tabs + built-in synth + cursor + loop/speed; the cursor can follow the original recording via sync points from our beat tracker | MPL-2.0. ⚠️ **Since v1.9.0 (2026-10-31)** scores over 10 bars show a non-removable "♪ alphaTab.net" credit, and a move to an attribution license (CPAL-like) is planned. Its synth and backing track can't play together, so drive it from **our own** clock |
| **[OpenSheetMusicDisplay](https://github.com/opensheetmusicdisplay/opensheetmusicdisplay)** | MusicXML lead sheets and piano scores | 🟢 BSD-3 (no free playback, so use our own synth) |
| **[Verovio](https://github.com/rism-digital/verovio)** | engraving (client WASM or server SVG) | 🟡 LGPL |
| **[abcjs](https://github.com/paulrosen/abcjs)** | light ABC lead sheets with chord playback; pairs with SheetSage2's ABC output | 🟢 MIT |
| VexFlow | custom practice widgets | 🟢 MIT |
| Chord + lyrics sheets | our own ChordPro-style renderer on tonal + svguitar | 🟢. Avoid ChordSheetJS in a closed app (GPL-2.0) |
| **[Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch)** | slow down or transpose the original song and stems in the browser (AudioWorklet); best at 0.75–1.5× | 🟢 MIT |
| **[SpessaSynth](https://github.com/spessasus/spessasynth_lib)** + MuseScore_General.sf3 | SoundFont synth for generated parts | 🟢 Apache / MIT |
| smplr, Tone.js | sampled piano, metronome, transport | 🟢 MIT |
| *Buy option* | **Soundslice** embed: notation synced to real recordings with loop, slow-down, transpose; $100/mo for the first 200 users | proprietary |

### 3.8 Practice mode (real-time feedback)
**Principle:** *verify the notes we expect at the time we expect them.* We know both from the score and our playback clock. Don't transcribe the player from scratch.

| Instrument | Method | Feasibility |
|---|---|---|
| **Piano + MIDI keyboard** | Web MIDI (Chrome/Edge/Android) or CoreMIDI (iOS/Mac native). ±40 ms "perfect" and ±70 ms "good" after the latency offset | ✅ exact |
| **Voice** | Live needle: pitchy (McLeod method) or PESTO. Phrase scoring: SwiftF0. Full credit within ±50 cents, octave-folded, ~35–45 % of each note's duration on pitch (UltraStar/Performous/YARG conventions); difficulty presets of ±0/1/2 semitones | ✅ reliable |
| **Guitar, single notes** | monophonic tracker with the expected note as a prior ([Cycfi Q](https://github.com/cycfi/q) BACF, MIT) | ✅ ~40–90 ms decisions (estimate) |
| **Guitar, chords** | check the expected pitch classes are present (≥~60 % of chord tones, no strong foreign tones) | ✅ at chord level (~90 % accuracy on phone recordings in 2025 research). ❌ not per string; offer line-in or MIDI guitar for a strict mode |
| **Acoustic piano via mic** | fixed-template NMF restricted to the expected notes, with templates from a 60-second calibration | ✅ melody + simple chords (Simply Piano and Anything Piano ship this); score dense pedaled passages leniently |

Must-haves:
- **Mix and audio setup**
  - Play a **minus-one mix** (the user's stem muted).
  - Make **headphones** the default. Speaker bleed fools the mic, and echo cancellers are tuned for speech. iOS 18.2+ has a music-capable echo-cancelled input on 2024+ iPhones.
  - Turn off `echoCancellation`, `noiseSuppression` and `autoGainControl` in browser capture.
- **Latency**
  - Run a **latency calibration chirp** at setup. Browser round-trip latency measured 39–105 ms on the same machine, with Safari around 100 ms.
  - Re-adjust the offset after each take.
- **Scoring**
  - Weight targets by transcription confidence.
  - Show low-confidence notes but don't score them.
  - Never mark the user "wrong" on weak evidence, because the auto-transcription itself can be wrong.

Open-source apps to learn from:
- **[UltraStar Play](https://github.com/UltraStar-Deluxe/Play)** (MIT) and **[UltraStar Deluxe](https://github.com/UltraStar-Deluxe/USDX)** (GPL): singing scoring
- **[YARG](https://github.com/YARC-Official/YARG)** (LGPL): timing windows
- **[Neothesia](https://github.com/PolyMeilex/Neothesia)** (GPL): falling notes
- **fee[dB]ack** (AGPL): guitar
- **[Matchmaker](https://github.com/pymatchmaker/matchmaker)** (Apache): score following for a "wait for me" mode

⚠️ **Patents to review before selling:** Yousician **US10235898B1** (to ~2037) and Zoundio **US10360889B2** (to ~2035) cover real-time performance-feedback ideas.

---

## 4. Licensing cheat sheet
- **Clean code + weights, usable in a product (🟢):**
  - Analysis models: Beat This!, SwiftF0, RMVPE weights, ISMIR-2019 chords, BTC, allin1, Qwen3-ASR, Whisper/WhisperX, Basic Pitch
  - Symbolic toolkits: music21, partitura, tonal, chords-db, svguitar, tuttut, PianoPlayer
  - Display and audio: OSMD, abcjs, VexFlow, Signalsmith Stretch, SpessaSynth, pitchy, Cycfi Q, Meyda, librosa
  - Runtimes: ONNX Runtime, coremltools
- **Permissive label but trained on non-commercial data (🟡, ask a lawyer):** Transkun, Kong piano, YourMT3+ weights, Basic Pitch (partly), Demucs.
- **Personal use only (🔴):**
  - Transcription: MuScriptor, SheetSage2 (+ MERT-v2), Aria-AMT, ChordFormer, ADTOF
  - Arrangement: Etude, PiCoGen2
  - Singing: GAME/SOME, ROSVOT
  - Separation: most community RoFormer checkpoints
  - Older toolkits: madmom models, Essentia models, Sheet Sage v1 (Jukebox)
- **Copyleft code to keep out of a closed app, or isolate:**
  - AGPL: Essentia, Rubato, JUCE (unless you buy the paid license)
  - GPL: YourMT3 code, MuseScore (fine as a separate server tool), ChordSheetJS, aubio, pitchfinder, Neothesia
  - LGPL (Verovio, PESTO, FluidSynth): OK as replaceable modules
- **Clean data:** GuitarSet, Slakh2100, VocalSet, vocadito (CC BY 4.0) and PDMX (public domain). **Not clean:**
  - MAESTRO (NC-SA)
  - MUSDB18 (educational only)
  - MoisesDB (NC)
  - Hooktheory (its ToS bans training *and* evaluation)
  - MIR-ST500
- **Synthetic training data:** major sample libraries now explicitly ban AI training: Native Instruments, Spitfire, EastWest, Toontrack, and Splice (which also covers non-generative models). Use MIT/CC0 SoundFonts (MuseScore_General, FluidR3, Salamander piano, VSCO 2 CE).
- **Commercial shortcut, paid APIs:**
  - AudioShake: stems; claims licensed training data; on-device SDK
  - Mirelo Audio-to-MIDI Pro: multi-instrument → MIDI/MusicXML/tab
  - Music.AI: $0.07/min per stem; chords $0.04, beats $0.03, lyrics $0.17
  - Klangio API: $99–499/mo
  
  None offers IP indemnity in its public terms, and all forbid training your own models on their outputs, so negotiate an order form.

## 5. Legal basics (not legal advice)
- **Input:** a shipped app should be **upload-only** (or record in-app).
  - YouTube's ToS bans downloading, and its API policy bans tools that "separate, isolate, or modify" its audio.
  - Apple guideline 5.2.3 and Google Play policy prohibit download/convert tools.
  - Spotify and Apple Music are DRM-protected.
  - yt-dlp for your own local tests is a personal choice; don't ship it.
- **Outputs:**
  - In the US, an arrangement is a derivative work. Private transcription for personal practice leans on fair use, which is plausible but untested for an AI service.
  - **Sharing or selling** transcriptions of copyrighted songs needs publisher licenses. That's why Ultimate Guitar and Songsterr pay royalties, and why ArrangeMe exists.
  - Chord progressions alone aren't protectable (*Structured Asset Sales v. Sheeran*, 2d Cir. 2024), so chord charts are the lowest-risk output.
  - **Lyrics** need their own license (LyricFind/Musixmatch), even when our own ASR transcribed them.
- **AI training:** *Thomson Reuters v. ROSS* (3d Cir., No. 25-2153, filed Sept 29, 2026) held that copying copyrighted material to train a competing non-generative AI tool was not fair use. That is a warning against training on scraped tabs or lead sheets. Other rulings (*Bartz v. Anthropic*, *Kadrey v. Meta*) lean the other way for generative models. Whether weights trained on non-commercial data are restricted is unsettled.
- **App stores:**
  - Apple 2.5.14: mic-recording consent and an indicator.
  - Apple 5.1.2(i): disclose, and get consent, before sending audio to a cloud or third-party AI.
- **If we ever host uploads:** register a DMCA agent ($6, renewed every 3 years) and set up a takedown process and a repeat-infringer policy.
- **Get a music-IP lawyer before charging money.**

## 6. Platform and architecture
- Notation libraries are JavaScript, so **the UI is TypeScript, written once.**
- Heavy ML runs in Python (PyTorch MPS / MLX) on a Mac or server, or as converted Core ML/ONNX models on devices.
- **iOS is the binding constraint:**
  - no Web MIDI in Safari or any iOS WebView
  - ~100 ms WebKit audio round trip
  - no AGC/noise-suppression controls
  
  Serious iPhone practice needs native audio and MIDI.

| Phase | Stack |
|---|---|
| **1 · Personal prototype (this M4)** | React/TypeScript UI in **Chrome** (Web MIDI works there) talking to a **local FastAPI/WebSocket Python service** that runs the ML pipeline on PyTorch MPS / MLX. No packaging. Optionally wrap it in **Tauri** with a Python sidecar later. |
| **2 · Product, Apple first** | **Capacitor** app (iPhone/iPad, also runs on Apple-silicon Macs) + Swift plugins: practice engine (AVAudioEngine/AudioKit with measured latency), CoreMIDI, Core ML models, iOS 26 `BGContinuedProcessingTask` for long jobs, model download after install. Optional server for heavy jobs, with consent. |
| **3 · Expand** | Android: same app + Kotlin/Oboe plugin (Web MIDI works in Android WebView). Web: same UI + GPU server for separation. Windows/Linux: Electron or Tauri. |

Avoid: Python inside App Store builds, AGPL JUCE in a closed app, and Superpowered (being sunset).

## 7. Compute and cost
- **On the M4:** htdemucs separates 2 minutes of audio in ~1–3 s on an M4 Max. A base M4 is slower (budget tens of seconds), and RoFormers take minutes. Fine for a personal app; benchmark locally.
- **Self-hosted serverless GPU** (Modal, RunPod): ≈ $0.005–0.02 per song when warm. Cold starts dominate at low volume.
- **Commercial APIs:** ≈ $0.50–4 per 4-minute song. For example, Music.AI 4 stems + chords + beats + lyrics ≈ $2.08.
- **Browser-only** separation works but takes minutes per song and 80–470 MB downloads.

## 8. Suggested roadmap
1. **M0: test set and harness (week 1).**
   - Pick 20–30 songs we own across genres.
   - Run them through the Songscription, Klangio, Moises and Chord ai free tiers to see the bar.
   - Write `mir_eval` scoring scripts, plus a musician readability rating.
2. **M1: "Sing it" lead sheet (personal).**
   - Pipeline: upload → vocal/instrumental split → Beat This! grid → SheetSage2 (or the permissive stack) → quantized lead sheet (melody + chords + lyrics).
   - Display it with the original audio, slow-down, loop and transpose-to-your-range.
   - Add a live singing pitch meter with scoring. UltraSinger is the reference.
3. **M2: Piano.**
   - "Full" level: Transkun on the piano stem.
   - "Easy/medium": rule-based arrangements from the lead sheet.
   - Practice with a MIDI keyboard.
4. **M3: Guitar.**
   - Chord chart with diagrams and capo suggestions.
   - Tabs via the fingering engine.
   - Mic chord verification and single-note checking.
5. **M4: Editing layer.** Quick fixes: tap tempo, move barline, fix a chord, fix a note. Every AI chart needs touch-ups.
6. **M5: Productize.** Swap 🔴 parts for APIs or our own models, get the legal review, and build the Capacitor app.

## 9. Open questions and risks
- **Local speed:** RoFormers, SheetSage2 and MuScriptor speeds on a **base M4** need a local benchmark.
- **Commercial licenses:** will the authors of MuScriptor, SheetSage2, Etude and ChordFormer license commercially?
- **Practice-mode accuracy:** right/wrong accuracy with real rooms and speakers has no public benchmark, so we'd record our own.
- **Not yet researched:**
  - a full patent landscape (only ByteDance, Yousician and Zoundio surfaced)
  - the in-app editor design
  - the internal score format (MusicXML vs MNX vs our own JSON + exports)
- **Small projects:** several useful pieces are one-maintainer projects (tutts, K10 key model, RubricNet, pitchy is dormant). Vendor and regression-test them.

---

## Appendix: verification notes
- **Personally re-verified on 2026-11-12:**
  - `facebookresearch/demucs` is archived.
  - SheetSage2 and MuScriptor weights are CC BY-NC 4.0, and MuScriptor's code is MIT.
  - US 12,542,148 (Lemon Inc./ByteDance, band-split transformers) is active.
  - The Anything Piano App Store listing: v1.0.24, released 2026-07-10, 4.8★ from 184 ratings.
  - alphaTab's attribution page: mandatory credit, planned CPAL-like license.
  - The text of the *Thomson Reuters v. ROSS* opinion.
- **Gaps in coverage:** the research agents' shared web-search quota ran out partway, so later checks used direct fetches of primary pages only. A few items are marked "unverified" in `findings.json`.
