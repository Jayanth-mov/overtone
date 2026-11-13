# Research Brief: Song → Notes → Practice

*Condensed 2026-11-12 from an 18-agent research pass, with each area fact-checked. This is the short version to keep at hand while building. The full report with tables and legal notes is [`research.md`](research.md). Every source URL is in [`research-data/findings.json`](research-data/findings.json). Repo stats are in [`research-data/github-stats.md`](research-data/github-stats.md).*

---

## 1. Why build this

No product does the whole loop: **any song → stems → readable notation for different instruments (easy/medium/full) → live feedback while you play or sing.**

| Closest today | Has | Missing |
|---|---|---|
| Songscription + Anything Piano | any song → sheet/tabs/lead sheets, 5 piano levels, live right/wrong feedback | feedback is piano-only, iPhone-only, falling bars instead of notation |
| La Touche Musicale | convert → practice | piano-centric |
| Klangio | widest notation output (piano, guitar tabs, vocals + lyrics) | no practice mode; accuracy complaints |
| Moises | stems, chords, capo, key/tempo, lyrics | no melody notes, no feedback |
| Yousician / Simply / Rocksmith+ | live feedback | their own song catalogs only |

**Our opening:** live **voice and guitar** feedback on a song you upload, practiced on **real notation synced to the original recording**, in one app.

What reviewers and users criticize in existing tools:
1. **Unreadable charts.** The pitches are usually right; meter, rhythm, hand assignment and string choice are wrong.
2. **Stacked subscriptions.** People pay for stems, notation and practice separately.
3. **Catalog limits** in the practice apps.

## 2. The three ideas that shape the design

1. **One time-aligned "smart lead sheet" per song.** It holds the beat/bar grid, key, sections, chords, melody with lyrics, and notes per instrument, each with a confidence value. Models feed it and can be swapped behind it.
2. **Interpretations are deterministic transforms of that score.** Level (easy/medium/full), instrument, and transpose/capo are all computed from it, so switching is instant and explainable. Rule-based arranging still beats ML on playability, and every strong ML arranger is non-commercial.
3. **Practice mode verifies the notes it expects.** We know which note should sound and when, from the score and our own playback clock. Checking for that is much easier than transcribing the player from scratch.

## 3. Chosen stack per stage

🟢 = safe for a product · 🟡 = permissive label but trained on non-commercial data · 🔴 = personal use only

| Stage | First choice | Fallback / upgrade | Expect |
|---|---|---|---|
| Stem separation | **python-audio-separator** 🟢 code, running **BS-RoFormer SW** 6-stem 🔴 | **Demucs htdemucs / htdemucs_ft** 🟡 (fast; 4 stems); commercial: AudioShake | vocals ~11 dB SDR, bass/drums ~14, guitar ~9, piano ~8. Guitar and piano stems are *hints*, not clean audio |
| Beats / downbeats / tempo | **Beat This!** 🟢 | madmom DBN code for tempo smoothing | F1 ~89–96 on pop; downbeats ~78; half/double-tempo errors happen |
| Chords | **BTC** or the **ISMIR-2019 large-vocab** model 🟢 | ChordFormer 🔴 (+4–5 points) | 76–80 % maj/min, 64–69 % with sevenths → show simple chords, make them editable |
| Key | our own estimator (chroma + chord/melody histograms) 🟢 | K10 key CNN 🟢 | profile methods lag CNNs by ~20 points; combine evidence |
| Sections | self-similarity segmentation (librosa) 🟢 | allin1 🟢 (needs a fork for current PyTorch) | rough verse/chorus blocks |
| Vocal pitch | **SwiftF0** 🟢 (ONNX, ~180× real time) | RMVPE 🟢 as second opinion | pitch itself is essentially solved |
| Singing → notes | **our own segmenter** on top of SwiftF0 🟢 | GAME/SOME 🔴, YourMT3+ 🟡 | the weakest link; best models ~0.47–0.49 COnPOff on real pop |
| Lyrics + word timing | **Whisper large-v3-turbo** (MLX on Apple Silicon) 🟢 | Qwen3-ASR + ForcedAligner 🟢 (beat Whisper at MIREX 2026: 25.9 vs 28.6 % WER) | ~20–30 % word errors on songs → make lyrics editable |
| Piano notes | **Transkun v2** 🟡 (98.3 % onset F1 on clean piano) | Kong piano transcription 🟡 | great on clean piano, weaker on separated stems |
| Guitar / bass notes | **Basic Pitch** 🟢 on the separated stem | YourMT3+ 🟡 (server) | usable; then run a fingering algorithm for tabs |
| Whole lead sheet in one model | — | **SheetSage2** 🔴 (Oct 2026): beats, key, chords, sections, melody as ABC + MIDI | the accuracy target to compare against |
| Full-mix multi-instrument | — | **MuScriptor** 🔴 (gated download; ~48 F1 on real music vs ~22 for YourMT3+) | best open model, non-commercial |
| Notes → readable score | **our own beat-grid quantizer** + key/spelling rules 🟢 | Rubato 🔴 AGPL, MIDI2ScoreTransformer (no license) | **the real differentiator, and the hard part** |
| Arrangements | **rule engine** from the lead sheet 🟢 (tonal, chords-db, svguitar, tuttut-style fingering) | Etude 🔴 for AI piano covers | 3 checkable levels per instrument |
| Notation display | **alphaTab** (notation + tabs + cursor) | OSMD 🟢, abcjs 🟢, Verovio 🟡 | see gotchas below |
| Playback | Web Audio + **Signalsmith Stretch** 🟢 (slow-down / transpose) | — | best at 0.75–1.5× |
| Live pitch | **pitchy** (McLeod method) 🟢 for the needle | PESTO 🟡 (<10 ms), SwiftF0 for phrase scoring | reliable for voice and single notes |
| Keyboard input | **Web MIDI** (Chrome/Edge only) | CoreMIDI in a native shell | exact |

## 4. Numbers worth remembering

- **Practice scoring conventions** (from open-source karaoke and rhythm games):
  - Full credit within ±50 cents, none beyond ±100–150 cents.
  - Fold octaves.
  - Require only ~35–45 % of each note's duration on pitch.
  - Timing windows for instruments: ±40 ms "perfect", ±70 ms "good", after latency compensation.
- **Browser audio round-trip latency:** 39–105 ms depending on browser, Safari ≈ 100 ms. Calibrate per device, and re-adjust after each take.
- **Guitar chords by microphone:** ~90 % chord-level accuracy in 2025 research. A "≥60 % of expected chord tones present" rule works. Per-string checking does not work.
- **Speed on Apple Silicon:** Demucs separates 2 minutes of audio in ~1–3 s on an M4 Max. RoFormers take minutes per song. The base M4 is slower, so measure locally.
- **Cost if we ever use paid APIs:** ≈ $0.50–4 per song. Self-hosted GPU ≈ $0.005–0.02 per song.

## 5. Gotchas found during research

- **alphaTab:** since v1.9.0 (2026-10-31), scores over 10 bars show a non-removable "♪ alphaTab.net" credit, and a license change to an attribution license is planned. Its synth and backing track can't play together, so **our audio engine owns the clock** and drives the cursor.
- **Basic Pitch** hasn't had a release since Aug 2024, so pin it. It can't stream, so it's offline-only.
- **Demucs:** Meta's repo is archived; the author's fork is maintenance-only. The 6-stem model's piano stem is unusable (2.2 dB).
- **Dormant or tiny projects:** madmom, allin1, BTC, stable-ts and pitchy are dormant; tutts and K10 are tiny. Vendor small models rather than depending on their packaging.
- **Avoid in a closed product:** Essentia (AGPL), ChordSheetJS (GPL-2.0), aubio (GPL), pitchfinder (GPL), madmom's models (non-commercial).
- **Web MIDI** doesn't exist in Safari or on iOS. Serious iPhone practice needs a native shell.
- **Microphone practice:**
  - Play a minus-one mix (the user's part muted).
  - Default to headphones.
  - Turn off the browser's echo cancellation, noise suppression and auto gain.
- **Audio-LLMs** (Gemini, GPT audio, Qwen-Omni) hear pitch unreliably. Use LLMs only on symbolic data, e.g. turning "easy jazzy version in a lower key" into engine settings.
- **MVSEP** (hosted separation) had a breach in Oct 2026. Don't send audio there.

## 6. If this becomes a product

- **Input:** upload-only. No YouTube, Spotify or Apple Music ingestion; their terms and the app stores forbid it.
- **Output:** private to the uploader by default. Sharing or selling transcriptions needs publisher licenses. Chord charts are the lowest-risk output. **Lyrics need their own license**, even when our own speech recognition produced them.
- **Models:** replace every 🔴 component with a licensed API (AudioShake, Mirelo, Music.AI, Klangio) or our own models trained on clean data (GuitarSet, Slakh2100, VocalSet, PDMX). Treat 🟡 as "ask a lawyer".
- **Patents to review:**
  - ByteDance US 12,542,148 (band-split transformer separation)
  - Yousician US10235898B1 (real-time practice feedback)
  - Zoundio US10360889B2 (real-time practice feedback)
- **AI-training case law is moving.** *Thomson Reuters v. ROSS* (3d Cir., Sept 2026) went against training a competing non-generative tool on copyrighted material.
- Get a music-IP lawyer before charging money.

## 7. This machine

- Apple M4 (10-core GPU), 32 GB RAM, macOS 26.2. Chrome is installed (needed for Web MIDI).
- **The internal disk has ~14 GB free.** All environments, caches and model weights live on this SSD. Source `scripts/env.sh` before any install or run.
- The SSD is **exFAT**:
  - No hardlinks.
  - Every small file occupies 1 MB on disk, so environments look huge.
  - The folder path contains a space, so quote paths everywhere.
  - Small-file speed is fine.
