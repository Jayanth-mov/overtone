"""The command-line contract (spec §3.2): JSON Lines on stdout, result files, error events."""

from __future__ import annotations

import json
import subprocess
import sys

import numpy as np
import pytest
import soundfile as sf
from conftest import FIXTURES, TOOL_DIR, load_schema, run_tool


def test_usage_errors_are_events():
    rc, events, _ = run_tool("frobnicate", "--out", "x")
    assert rc == 2
    assert events[-1]["event"] == "error" and "invalid choice" in events[-1]["message"]
    rc, events, _ = run_tool("melody")
    assert rc == 2 and events[-1]["event"] == "error"
    rc, events, _ = run_tool("lyrics", "--out", "x", "--input", "a.wav", "--blend-db", "-3")
    assert rc == 2 and "--blend-db" in events[-1]["message"]


def test_missing_input_is_an_error_event(out_dir):
    rc, events, _ = run_tool("melody", "--input", str(out_dir / "nope.wav"), "--out", str(out_dir))
    assert rc == 3
    assert events[-1] == {"event": "error", "message": f"Input audio not found: {out_dir / 'nope.wav'}"}


def test_unreadable_input_is_an_error_event(out_dir):
    bad = out_dir / "bad.wav"
    bad.write_bytes(b"RIFF this is not audio")
    rc, events, _ = run_tool("melody", "--input", str(bad), "--out", str(out_dir))
    assert rc == 3
    assert events[-1]["event"] == "error" and "Cannot read audio" in events[-1]["message"]


def test_stdout_carries_protocol_only():
    code = ("from overtone_vocals.protocol import claim_stdout\n"
            "import os\n"
            "p = claim_stdout()\n"
            "print('stray print from a library')\n"
            "os.write(1, b'stray bytes from C code\\n')\n"
            "p.log('hello')\n"
            "p.progress(0.5, 'half')\n"
            "p.result(['a.json'])\n")
    proc = subprocess.run([sys.executable, "-c", code], cwd=TOOL_DIR, capture_output=True, text=True)
    lines = proc.stdout.splitlines()
    assert [json.loads(line)["event"] for line in lines] == ["log", "progress", "result"]
    assert "stray print" in proc.stderr and "stray bytes" in proc.stderr


@pytest.mark.slow
def test_melody_command_on_fixture(out_dir):
    rc, events, stderr = run_tool("melody", "--input", str(FIXTURES / "synth_waltz" / "stems" / "vocals.flac"),
                                  "--out", str(out_dir))
    assert rc == 0, stderr
    assert all(e["event"] in ("progress", "log", "result") for e in events)
    assert events[-1] == {"event": "result", "files": [str(out_dir / "melody.json")]}
    progress = [e["progress"] for e in events if e["event"] == "progress"]
    assert progress == sorted(progress) and progress[-1] == 1.0

    doc = json.loads((out_dir / "melody.json").read_text())
    melody = load_schema().MelodyFile.model_validate(doc)  # the backend's contract
    assert melody.tool.name == "vocals" and melody.tool.device == "cpu" and "swift-f0" in melody.tool.model
    assert melody.f0.hop_s == pytest.approx(0.016)
    assert len(melody.f0.hz) == len(melody.f0.confidence)
    hz = np.array(melody.f0.hz)
    assert (hz == 0).any() and (hz > 0).any()
    duration = sf.info(str(FIXTURES / "synth_waltz" / "stems" / "vocals.flac")).duration
    assert len(hz) * melody.f0.hop_s == pytest.approx(duration, abs=0.05)
    assert 40 <= len(melody.notes) <= 60
    for a, b in zip(melody.notes, melody.notes[1:]):
        assert a.start < a.end <= b.start + 1e-6
    assert all(n.midi == int(np.floor(n.pitch + 0.5)) for n in melody.notes)  # halves round up
    assert all(0 <= n.confidence <= 1 for n in melody.notes)


def test_silent_stem_gives_empty_melody(out_dir):
    path = out_dir / "silent.wav"
    sf.write(str(path), np.zeros((44100 * 3, 2), dtype=np.int16), 44100, subtype="PCM_16")
    rc, events, stderr = run_tool("melody", "--input", str(path), "--out", str(out_dir))
    assert rc == 0, stderr
    doc = json.loads((out_dir / "melody.json").read_text())
    load_schema().MelodyFile.model_validate(doc)
    assert doc["notes"] == [] and not any(doc["f0"]["hz"])
    assert any(e["event"] == "log" and e["level"] == "warning" for e in events)


def test_silent_stem_gives_empty_lyrics_without_a_model(out_dir):
    path = out_dir / "silent.wav"
    sf.write(str(path), np.zeros((44100 * 3, 2), dtype=np.int16), 44100, subtype="PCM_16")
    rc, events, stderr = run_tool("lyrics", "--input", str(path), "--out", str(out_dir), "--language", "en",
                                  "--no-download", "--models-dir", str(out_dir / "no-models"))
    assert rc == 0, stderr
    doc = json.loads((out_dir / "lyrics.json").read_text())
    lyrics = load_schema().LyricsFile.model_validate(doc)
    assert lyrics.segments == [] and lyrics.language == "en"


def test_lyrics_without_weights_fails_cleanly(out_dir):
    rc, events, _ = run_tool("lyrics", "--input", str(FIXTURES / "synth_waltz" / "stems" / "vocals.flac"),
                             "--out", str(out_dir), "--no-download", "--models-dir", str(out_dir / "no-models"))
    assert rc == 4
    assert events[-1]["event"] == "error" and "setup" in events[-1]["message"]


def test_source_mix_needs_a_mix():
    rc, events, _ = run_tool("lyrics", "--out", "x", "--input", "a.wav", "--source", "mix")
    assert rc == 2 and "needs --mix" in events[-1]["message"]


def test_unknown_language_is_a_usage_error():
    rc, events, _ = run_tool("lyrics", "--out", "x", "--input", "a.wav", "--language", "klingon")
    assert rc == 2 and "unknown language" in events[-1]["message"]
