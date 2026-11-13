"""Validate Overtone's test fixtures.

Synthetic songs (fixtures/synth_*): audio format, stems summing to the mix, levels,
and a self-consistent, audio-aligned ground truth.  Real songs (data/test-songs):
present, sha256-verified, with lyrics, timings and the 30-second excerpt.

    . scripts/env.sh && uv run --project backend pytest fixtures/test_fixtures.py -v -s

``-s`` shows the per-stem RMS/peak report.  Set ``OVERTONE_FIXTURE_REGEN=1`` to also
re-render the synthetic songs into .cache/ and compare them byte for byte with the
committed files (about 30 s; needs FluidSynth and the SoundFont).
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import subprocess
import sys
from functools import cache
from pathlib import Path

import mido
import numpy as np
import pytest
import soundfile as sf

FIXTURES = Path(__file__).resolve().parent
ROOT = FIXTURES.parent
TEST_SONGS = ROOT / "data" / "test-songs"
SR = 44100
CANONICAL_STEMS = ("vocals", "drums", "bass", "guitar", "piano", "other")
HARTE = re.compile(r"^(N|[A-G](#|b)?:(maj|min|7|maj7|min7|dim|aug|sus2|sus4|min6|6|9|maj9|min9|hdim7|dim7)(/\w+)?)$")

EXPECTED = {
    "synth_pop": {
        "tempo": 96.0, "numerator": 4, "pickup": 0, "key": ("G", "major"),
        "stems": ["vocals", "drums", "bass", "guitar", "piano", "other"],
        "duration": (45.0, 60.0), "melody_range": (55, 76),  # G3..E5
        "sections": ["Intro", "Verse", "Chorus", "Outro"],
        "section_bars": [4, 8, 8, 2],
        "min_rests": 5,  # rests of 0.4 s or more between phrases
        "parts": {"piano", "bass", "guitar", "other"},
    },
    "synth_waltz": {
        "tempo": 126.0, "numerator": 3, "pickup": 1, "key": ("D", "minor"),
        "stems": ["vocals", "drums", "bass", "piano"],
        "duration": (27.0, 33.0), "melody_range": (55, 76),
        "sections": ["Verse", "Verse", "Outro"],
        "section_bars": [8, 8, 3],
        "min_rests": 3,
        "parts": {"piano", "bass"},
        "progression": ["D:min", "A:7", "D:min", "G:min", "C:maj", "F:maj", "A:7", "D:min"],
    },
}
SYNTH = sorted(EXPECTED)


@cache
def truth(slug: str) -> dict:
    return json.loads((FIXTURES / slug / "truth.json").read_text())


@cache
def audio(slug: str, name: str) -> np.ndarray:
    """int16 samples (frames, 2) of mix.flac or stems/<name>.flac."""
    path = FIXTURES / slug / ("mix.flac" if name == "mix" else f"stems/{name}.flac")
    data, sr = sf.read(path, dtype="int16", always_2d=True)
    assert sr == SR
    return data


def spb(t: dict) -> float:
    return 60.0 / t["tempo_bpm"]


def music_end(t: dict) -> float:
    return t["downbeats"][-1] + t["time_signature"]["numerator"] * spb(t)


def dbfs(x: float) -> float:
    return 20 * math.log10(x) if x > 0 else float("-inf")


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# --------------------------------------------------------------------------- #
# Synthetic songs: files and audio
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("slug", SYNTH)
def test_files_present(slug):
    t = truth(slug)
    assert t["stems"] == EXPECTED[slug]["stems"]
    assert t["stems"] == [s for s in CANONICAL_STEMS if s in t["stems"]], "stems not in canonical order"
    for name in ("mix.flac", "song.mid", "truth.json"):
        assert (FIXTURES / slug / name).is_file(), name
    for s in CANONICAL_STEMS:
        assert (FIXTURES / slug / "stems" / f"{s}.flac").is_file() == (s in t["stems"]), s


@pytest.mark.parametrize("slug", SYNTH)
def test_audio_format_and_duration(slug):
    t = truth(slug)
    lo, hi = EXPECTED[slug]["duration"]
    assert lo <= t["duration_s"] <= hi
    assert t["sample_rate"] == SR
    assert abs(t["duration_s"] - t["num_samples"] / SR) < 1e-5
    for name in ["mix", *t["stems"]]:
        path = FIXTURES / slug / ("mix.flac" if name == "mix" else f"stems/{name}.flac")
        info = sf.info(path)
        assert (info.samplerate, info.channels, info.subtype, info.format) == (SR, 2, "PCM_16", "FLAC"), name
        assert info.frames == t["num_samples"], name


@pytest.mark.parametrize("slug", SYNTH)
def test_stems_sum_to_mix(slug):
    t = truth(slug)
    mix = audio(slug, "mix").astype(np.float64) / 32768
    total = np.zeros_like(mix)
    print(f"\n{slug}: {t['duration_s']:.2f} s")
    print(f"  {'':7} {'RMS dBFS':>9} {'peak dBFS':>10}")
    for name in ["mix", *t["stems"]]:
        x = audio(slug, name).astype(np.float64) / 32768
        if name != "mix":
            total += x
        rms, peak = float(np.sqrt(np.mean(x * x))), float(np.max(np.abs(x)))
        print(f"  {name:7} {dbfs(rms):9.2f} {dbfs(peak):10.2f}")
        recorded = t["levels"]["mix"] if name == "mix" else t["levels"]["stems"][name]
        assert abs(recorded["rms_dbfs"] - dbfs(rms)) < 0.01, name
        assert abs(recorded["peak_dbfs"] - dbfs(peak)) < 0.01, name
        assert dbfs(rms) > -45, f"{name} is nearly silent"
    residual = float(np.sqrt(np.mean((mix - total) ** 2)))
    print(f"  stems sum to mix: residual RMS {residual:.2e}")
    assert residual < 1e-3


@pytest.mark.parametrize("slug", SYNTH)
def test_mix_peak_is_minus_1_dbfs(slug):
    peak = np.max(np.abs(audio(slug, "mix").astype(np.int32))) / 32768
    assert -1.05 < dbfs(peak) < -0.95


@pytest.mark.parametrize("slug", SYNTH)
def test_vocals_are_prominent(slug):
    """The lead vocal is one of the two loudest stems (gated loudness, recorded at generation)."""
    stems = truth(slug)["levels"]["stems"]
    ranked = sorted(stems, key=lambda s: stems[s]["loudness_lufs"], reverse=True)
    assert "vocals" in ranked[:2], ranked


@pytest.mark.parametrize("slug", SYNTH)
def test_lead_in_is_silent_and_music_starts_on_time(slug):
    t = truth(slug)
    mix = audio(slug, "mix")
    starts = [n["start"] for n in t["melody"]] + [n["start"] for notes in t["parts"].values() for n in notes]
    first = min(starts + [t["beats"][0]])
    assert abs(t["beats"][0] - t["lead_in_s"]) < 1e-9
    assert 0.3 <= t["lead_in_s"] <= 1.0
    silent_until = int((first - 0.003) * SR)
    assert not np.any(mix[:silent_until]), "sound before the first note"
    window = mix[int(t["lead_in_s"] * SR) : int((t["lead_in_s"] + 0.1) * SR)]
    assert np.any(window), "nothing sounds right after the lead-in"


def _first_sound(x: np.ndarray) -> float:
    nz = np.flatnonzero(np.any(x != 0, axis=1))
    return nz[0] / SR if len(nz) else float("inf")


@pytest.mark.parametrize("slug", SYNTH)
def test_first_note_of_each_stem_is_sample_aligned(slug):
    """Each pitched stem is digitally silent until its first ground-truth note, and sounds within a few ms of it.

    This checks the FluidSynth latency compensation and the seconds written to truth.json.
    """
    t = truth(slug)
    notes = {"vocals": t["melody"], **t["parts"]}
    for stem in t["stems"]:
        if stem == "drums":
            continue
        first_note = min(n["start"] for n in notes[stem])
        onset = _first_sound(audio(slug, stem))
        # Never early; at most a few ms late, because a soft attack stays below 1 LSB of int16 for a moment.
        assert -0.002 < onset - first_note < 0.006, f"{stem}: sound at {onset:.4f} s, first note at {first_note:.4f} s"
    # Drums have no note list in the truth: their first hit lands on a beat.
    onset = _first_sound(audio(slug, "drums"))
    assert min(abs(onset - b) for b in t["beats"]) < 0.012


@pytest.mark.parametrize("slug", SYNTH)
def test_vocal_phrases_start_when_the_truth_says(slug):
    """After every rest of 0.4 s or more, vocal energy rises right at the next note's start."""
    t = truth(slug)
    x = audio(slug, "vocals").astype(np.float64).mean(axis=1)
    mel = t["melody"]
    checked = 0
    for prev, cur in zip(mel, mel[1:]):
        if cur["start"] - prev["end"] < 0.4:
            continue
        s = int(cur["start"] * SR)
        before = np.sqrt(np.mean(x[s - int(0.06 * SR) : s - int(0.01 * SR)] ** 2)) + 1e-9
        after = np.sqrt(np.mean(x[s + int(0.03 * SR) : s + int(0.09 * SR)] ** 2))
        assert 20 * math.log10(after / before) > 6, f"no onset at {cur['start']:.3f} s"
        checked += 1
    assert checked >= EXPECTED[slug]["min_rests"]


# --------------------------------------------------------------------------- #
# Synthetic songs: ground truth consistency
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("slug", SYNTH)
def test_header(slug):
    t, e = truth(slug), EXPECTED[slug]
    assert t["tempo_bpm"] == e["tempo"]
    assert t["time_signature"] == {"numerator": e["numerator"], "denominator": 4}
    assert t["pickup_beats"] == e["pickup"]
    assert (t["key"]["tonic"], t["key"]["mode"]) == e["key"]


@pytest.mark.parametrize("slug", SYNTH)
def test_beats_follow_the_tempo(slug):
    t = truth(slug)
    beats = np.array(t["beats"])
    assert np.allclose(np.diff(beats), spb(t), atol=2e-6), "beat spacing does not match tempo_bpm"
    n_bars = len(t["downbeats"])
    assert len(beats) == t["pickup_beats"] + n_bars * t["time_signature"]["numerator"]
    assert music_end(t) <= t["duration_s"]


@pytest.mark.parametrize("slug", SYNTH)
def test_downbeats_every_bar(slug):
    t = truth(slug)
    num, pickup = t["time_signature"]["numerator"], t["pickup_beats"]
    assert t["downbeats"] == t["beats"][pickup::num]
    assert abs(t["downbeats"][0] - (t["lead_in_s"] + pickup * spb(t))) < 1e-5


@pytest.mark.parametrize("slug", SYNTH)
def test_chords_cover_the_song_and_start_on_bar_lines(slug):
    t = truth(slug)
    chords = t["chords"]
    assert chords[0]["start"] == 0.0 and abs(chords[-1]["end"] - t["duration_s"]) < 1e-6
    bar_lines = t["downbeats"] + [music_end(t)]
    for a, b in zip(chords, chords[1:]):
        assert abs(a["end"] - b["start"]) < 1e-9, "gap or overlap between chords"
        assert a["label"] != b["label"], "repeated chords must be merged"
    for c in chords:
        assert HARTE.match(c["label"]), c["label"]
        assert c["end"] > c["start"]
        if c["label"] != "N":
            assert min(abs(c["start"] - d) for d in bar_lines) < 1e-5, f"{c} does not start on a bar line"
            assert min(abs(c["end"] - d) for d in bar_lines) < 1e-5, f"{c} does not end on a bar line"
    labels = [c["label"] for c in chords if c["label"] != "N"]
    assert any(":7" in lb or "maj7" in lb for lb in labels), "no seventh chord"
    if "progression" in EXPECTED[slug]:
        assert labels[:8] == EXPECTED[slug]["progression"]
    else:  # synth_pop: verse G-Em-C-D, chorus C-G-D-Em with a D7
        assert labels[4:8] == ["G:maj", "E:min", "C:maj", "D:maj"]
        assert labels[12:16] == ["C:maj", "G:maj", "D:maj", "E:min"]
        assert "D:7" in labels[16:20]


@pytest.mark.parametrize("slug", SYNTH)
def test_sections(slug):
    t, e = truth(slug), EXPECTED[slug]
    secs = t["sections"]
    assert [s["label"] for s in secs] == e["sections"]
    assert secs[0]["start"] == t["beats"][0]
    assert abs(secs[-1]["end"] - music_end(t)) < 1e-5
    bar_s = t["time_signature"]["numerator"] * spb(t)
    for i, (s, bars) in enumerate(zip(secs, e["section_bars"])):
        if i:
            assert s["start"] == secs[i - 1]["end"]
            assert min(abs(s["start"] - d) for d in t["downbeats"]) < 1e-5
        full = s["end"] - s["start"] - (t["pickup_beats"] * spb(t) if i == 0 else 0)
        assert abs(full - bars * bar_s) < 1e-4, f"{s['label']} is not {bars} bars long"


@pytest.mark.parametrize("slug", SYNTH)
def test_melody(slug):
    t = truth(slug)
    mel = t["melody"]
    lo, hi = EXPECTED[slug]["melody_range"]
    assert len(mel) >= 40
    assert all(set(n) == {"start", "end", "midi"} for n in mel)
    for a, b in zip(mel, mel[1:]):
        assert a["end"] <= b["start"], "melody is not monophonic"
    assert all(lo <= n["midi"] <= hi for n in mel), "melody outside the singable range"
    assert all(t["lead_in_s"] - 0.05 <= n["start"] < n["end"] <= music_end(t) for n in mel)
    gaps = [b["start"] - a["end"] for a, b in zip(mel, mel[1:])]
    assert sum(g >= 0.4 for g in gaps) >= EXPECTED[slug]["min_rests"], "too few rests between phrases"
    durs = sorted(round((n["end"] - n["start"]) / spb(t) * 2) / 2 for n in mel)
    assert {0.5, 1.0} <= set(durs), "expected eighths and quarters"
    # Melody notes are diatonic to the key (harmonic minor allows the raised 7th).
    tonic = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}[t["key"]["tonic"]]
    scale = {0, 2, 4, 5, 7, 9, 11} if t["key"]["mode"] == "major" else {0, 2, 3, 5, 7, 8, 10, 11}
    assert all((n["midi"] - tonic) % 12 in scale for n in mel)


@pytest.mark.parametrize("slug", SYNTH)
def test_parts(slug):
    t = truth(slug)
    assert set(t["parts"]) == EXPECTED[slug]["parts"]
    for part, notes in t["parts"].items():
        assert notes, part
        for n in notes:
            assert set(n) == {"start", "end", "midi", "velocity"}
            assert t["lead_in_s"] - 0.05 <= n["start"] < n["end"] <= music_end(t) + 1e-6, (part, n)
            assert 1 <= n["velocity"] <= 127 and 21 <= n["midi"] <= 108
        if part == "bass":
            for a, b in zip(notes, notes[1:]):
                assert a["end"] <= b["start"], "bass is not monophonic"


@pytest.mark.parametrize("slug", SYNTH)
def test_midi_file_matches_truth(slug):
    t = truth(slug)
    mid = mido.MidiFile(FIXTURES / slug / "song.mid")
    assert mid.type == 1
    meta = {m.type: m for m in mid.tracks[0] if m.is_meta}
    assert abs(mido.tempo2bpm(meta["set_tempo"].tempo) - t["tempo_bpm"]) < 0.01
    assert meta["time_signature"].numerator == t["time_signature"]["numerator"]
    tracks = {tr.name: tr for tr in mid.tracks[1:]}
    assert list(tracks) == t["stems"]
    tempo_s = meta["set_tempo"].tempo / 1e6 / mid.ticks_per_beat
    expected = {"vocals": t["melody"], **t["parts"]}
    for stem, track in tracks.items():
        tick, ons = 0, []
        for msg in track:
            tick += msg.time
            if msg.type == "note_on" and msg.velocity > 0:
                ons.append((tick * tempo_s + t["midi_offset_s"], msg.note))
        if stem in expected:
            notes = expected[stem]
            assert len(ons) == len(notes), stem
            got = sorted(ons)
            want = sorted((n["start"], n["midi"]) for n in notes)
            assert all(abs(a[0] - b[0]) < 1e-5 and a[1] == b[1] for a, b in zip(got, want)), stem
        else:
            assert ons, stem


def test_fixture_folder_size():
    total = sum(p.stat().st_size for p in FIXTURES.rglob("*") if p.is_file() and not p.name.startswith("._")
                and "__pycache__" not in p.parts)
    print(f"\nfixtures/ total: {total / 1e6:.2f} MB")
    assert total < 27e6, "fixtures/ is meant to stay around 25 MB"


@pytest.mark.skipif(os.environ.get("OVERTONE_FIXTURE_REGEN") != "1", reason="set OVERTONE_FIXTURE_REGEN=1 to re-render")
def test_generation_is_deterministic(tmp_path_factory):
    out = ROOT / ".cache" / "fixtures" / "regen-test"
    subprocess.run([sys.executable, str(FIXTURES / "generate.py"), "--out", str(out)], check=True, capture_output=True)
    for slug in SYNTH:
        names = ["mix.flac", "song.mid", "truth.json"] + [f"stems/{s}.flac" for s in truth(slug)["stems"]]
        for name in names:
            assert sha256(out / slug / name) == sha256(FIXTURES / slug / name), f"{slug}/{name} differs"


# --------------------------------------------------------------------------- #
# Real songs
# --------------------------------------------------------------------------- #

MANIFEST = json.loads((FIXTURES / "real_songs.json").read_text(encoding="utf-8"))
SONGS = {s["slug"]: s for s in MANIFEST["songs"]}
ALLOWED_LICENCES = re.compile(r"^(CC0 1\.0|CC BY \d\.\d|CC BY-SA \d\.\d|Public domain)$")
FETCH_HINT = "run scripts/fetch-test-songs.sh"


def test_real_songs_manifest():
    assert len(SONGS) == 3
    required = {"slug", "title", "artist", "licence", "licence_url", "source_page", "download_url", "file", "sha256",
                "duration_s", "lyrics_url", "lyrics_file", "lyrics_sha256", "attribution", "language", "genre"}
    for s in SONGS.values():
        assert required <= set(s), required - set(s)
        assert ALLOWED_LICENCES.match(s["licence"]), s["licence"]
        assert s["licence_url"].startswith("https://creativecommons.org/")
        assert 120 <= s["duration_s"] <= 300
        assert re.fullmatch(r"[0-9a-f]{64}", s["sha256"])
    assert any(s["language"] == "en" for s in SONGS.values())


@pytest.mark.parametrize("slug", sorted(SONGS))
def test_real_song_present_and_verified(slug):
    s = SONGS[slug]
    path = TEST_SONGS / s["file"]
    assert path.is_file(), f"{path} missing: {FETCH_HINT}"
    assert path.stat().st_size == s["size_bytes"]
    assert sha256(path) == s["sha256"], f"{path} is corrupt: {FETCH_HINT} --force"
    info = sf.info(path)
    assert info.samplerate == SR and info.channels == 2
    assert abs(info.frames / info.samplerate - s["duration_s"]) < 1.0


@pytest.mark.parametrize("slug", sorted(SONGS))
def test_real_song_lyrics_and_timings(slug):
    s = SONGS[slug]
    lyrics = TEST_SONGS / s["lyrics_file"]
    assert lyrics.is_file(), f"{lyrics} missing: {FETCH_HINT}"
    text = lyrics.read_text(encoding="utf-8")
    assert len(text.split()) >= 50
    if s["lyrics_url"].startswith("https://huggingface.co/"):  # pinned source: must match byte for byte
        assert sha256(lyrics) == s["lyrics_sha256"]
    if s["timings"]:
        tm = json.loads((TEST_SONGS / s["timings"]["file"]).read_text(encoding="utf-8"))
        for key in ("lines", "words"):
            items = tm[key]
            assert items, key
            assert all(0 <= x["start"] <= x["end"] <= s["duration_s"] and x["text"] for x in items), key
            starts = [x["start"] for x in items]
            assert starts == sorted(starts), f"{key} not in time order"
        assert len(tm["words"]) >= 100


def test_excerpt():
    e = MANIFEST["excerpt"]
    path = TEST_SONGS / e["file"]
    assert path.is_file(), f"{path} missing: {FETCH_HINT}"
    info = sf.info(path)
    assert (info.samplerate, info.channels, info.subtype, info.format) == (SR, 2, "PCM_16", "WAV")
    assert info.frames == round(e["duration_s"] * SR) == 1_323_000
    x, _ = sf.read(path, dtype="float64")
    assert dbfs(float(np.sqrt(np.mean(x * x)))) > -30, "excerpt is too quiet to contain the vocal"
    tm = json.loads((TEST_SONGS / e["timings_file"]).read_text(encoding="utf-8"))
    assert tm["song"] == e["song"] and tm["start_s"] == e["start_s"]
    assert len(tm["lines"]) >= 4 and len(tm["words"]) >= 30
    assert all(0 <= w["start"] <= w["end"] <= e["duration_s"] for w in tm["words"] + tm["lines"])
