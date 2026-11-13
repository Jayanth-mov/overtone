"""The command-line contract (docs/spec.md §3.2): JSON Lines on stdout, result files, errors."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from conftest import FIXTURES, PROJECT_ROOT, render_notes, run_tool

NOTES_KEYS = {"tool", "part", "notes", "pedal"}
TOOL_KEYS = {"name", "version", "model", "device", "elapsed_s"}


def check_protocol(events: list[dict]) -> None:
    kinds = [e["event"] for e in events]
    assert set(kinds) <= {"progress", "log", "result", "error"}
    progress = [e["progress"] for e in events if e["event"] == "progress"]
    assert progress == sorted(progress) and all(0.0 <= p <= 1.0 for p in progress)
    for e in events:
        if e["event"] == "log":
            assert e["level"] in ("debug", "info", "warning", "error") and isinstance(e["message"], str)


def check_notes_file(path: Path, part: str) -> dict:
    """Structural check equivalent to overtone.schema.NotesFile (extra fields forbidden)."""
    doc = json.loads(path.read_text())
    assert set(doc) == NOTES_KEYS
    assert set(doc["tool"]) == TOOL_KEYS and doc["tool"]["name"] == "notes"
    assert isinstance(doc["tool"]["elapsed_s"], float) and doc["tool"]["elapsed_s"] > 0
    assert doc["part"] == part
    for n in doc["notes"]:
        assert set(n) == {"start", "end", "midi", "velocity"}
        assert 0 <= n["start"] < n["end"]
        assert isinstance(n["midi"], int) and 0 <= n["midi"] <= 127
        assert isinstance(n["velocity"], int) and 1 <= n["velocity"] <= 127
    starts = [n["start"] for n in doc["notes"]]
    assert starts == sorted(starts)
    for p in doc["pedal"]:
        assert set(p) == {"start", "end"} and 0 <= p["start"] < p["end"]
    return doc


def transcribe(tmp_path: Path, wav: Path, part: str, *extra: str):
    out = tmp_path / f"out-{part}"
    code, events, stderr = run_tool("transcribe", "--out", str(out), "--input", str(wav), "--part", part,
                                    "--models-dir", str(tmp_path / "no-models"), *extra)
    return code, events, stderr, out


BASS_LINE = [(0.5, 0.9, 40), (1.0, 1.4, 45), (1.5, 1.9, 43), (2.0, 2.9, 38), (3.0, 3.3, 50)]


def test_transcribe_bass(tmp_path, write_wav):
    wav = write_wav("bass.wav", render_notes(BASS_LINE, 4.0))
    code, events, stderr, out = transcribe(tmp_path, wav, "bass")
    assert code == 0, stderr
    check_protocol(events)
    assert events[-1] == {"event": "result", "files": [str((out / "notes.bass.json").resolve())]}
    doc = check_notes_file(out / "notes.bass.json", "bass")
    assert doc["pedal"] == [] and doc["tool"]["model"] == "Basic Pitch (ONNX)"
    got = [(n["start"], n["end"], n["midi"]) for n in doc["notes"]]
    assert [m for _, _, m in got] == [m for _, _, m in BASS_LINE]
    for (s, _, _), (rs, _, _) in zip(got, BASS_LINE):
        assert abs(s - rs) < 0.03
    for a, b in zip(got, got[1:]):  # monophonic
        assert a[1] <= b[0] + 1e-9


def test_transcribe_guitar_chords_stay_within_six_voices_and_range(tmp_path, write_wav):
    chords = [(0.5, 1.4, [40, 47, 52, 56, 59, 64]), (1.5, 2.4, [45, 52, 57, 61, 64]), (2.5, 3.4, [43, 47, 50, 55, 59, 67])]
    notes = [(s + 0.012 * i, e, m) for s, e, ms in chords for i, m in enumerate(ms)]  # strummed
    wav = write_wav("guitar.wav", render_notes(notes, 4.0, decay=1.5))
    code, events, stderr, out = transcribe(tmp_path, wav, "guitar")
    assert code == 0, stderr
    doc = check_notes_file(out / "notes.guitar.json", "guitar")
    assert doc["notes"]
    assert all(38 <= n["midi"] <= 88 for n in doc["notes"])
    for t in np.arange(0.0, 4.0, 0.01):
        assert sum(1 for n in doc["notes"] if n["start"] <= t < n["end"]) <= 6
    found = {n["midi"] for n in doc["notes"]}
    expected = {m for _, _, ms in chords for m in ms}
    assert len(found & expected) >= 0.7 * len(expected)


def test_transcribe_other_and_mono_flac_input(tmp_path):
    sig = render_notes([(0.3, 2.0, 60), (0.3, 2.0, 64), (2.2, 3.5, 67)], 4.0, sr=48000, decay=0.3)
    path = tmp_path / "other.flac"
    sf.write(path, sig, 48000)  # mono, 48 kHz, FLAC: resampled internally
    code, events, stderr, out = transcribe(tmp_path, path, "other")
    assert code == 0, stderr
    doc = check_notes_file(out / "notes.other.json", "other")
    assert {60, 64, 67} <= {n["midi"] for n in doc["notes"]}


def test_silent_stem_gives_an_empty_result(tmp_path, write_wav):
    wav = write_wav("silent.wav", np.zeros(44100 * 2, dtype=np.float32))
    code, events, stderr, out = transcribe(tmp_path, wav, "piano")
    assert code == 0, stderr
    doc = check_notes_file(out / "notes.piano.json", "piano")
    assert doc["notes"] == [] and doc["pedal"] == []
    assert any(e["event"] == "log" and e["level"] == "warning" and "silent" in e["message"] for e in events)


@pytest.mark.parametrize("args,needle", [
    (["transcribe", "--out", "{tmp}/o", "--input", "{tmp}/missing.wav", "--part", "bass"], "not found"),
    (["transcribe", "--out", "{tmp}/o", "--input", "{tmp}/x.wav", "--part", "drums"], "invalid choice"),
    (["transcribe", "--out", "{tmp}/o", "--part", "bass"], "required"),
    (["frobnicate"], "invalid choice"),
    (["transcribe", "--out", "{tmp}/o", "--input", "{tmp}/garbage.wav", "--part", "bass"], "cannot read"),
])
def test_errors_are_reported_as_events(tmp_path, args, needle):
    (tmp_path / "garbage.wav").write_text("this is not audio")
    code, events, _ = run_tool(*[a.format(tmp=tmp_path) for a in args])
    assert code == 2
    assert events and events[-1]["event"] == "error" and needle in events[-1]["message"]
    assert not any(e["event"] == "result" for e in events)


def test_setup_installs_weights(tmp_path):
    models = tmp_path / "models"
    code, events, stderr = run_tool("setup", "--out", str(tmp_path / "o"), "--models-dir", str(models),
                                    "--quality", "fast")
    assert code == 0, stderr
    check_protocol(events)
    files = events[-1]["files"]
    assert events[-1]["event"] == "result" and len(files) == 3
    assert all(Path(f).is_file() and Path(f).is_relative_to(models / "notes") for f in files)
    code, events, _ = run_tool("setup", "--out", str(tmp_path / "o"), "--models-dir", str(models))
    assert code == 0 and sum("already present" in e.get("message", "") for e in events) == 3


@pytest.mark.slow
def test_transcribe_piano_excerpt_with_transkun(tmp_path, write_wav):
    """10 s of the waltz fixture's piano stem through Transkun on the CPU."""
    audio, sr = sf.read(FIXTURES / "synth_waltz" / "stems" / "piano.flac", dtype="float32")
    wav = write_wav("piano.wav", audio[: sr * 10], sr=sr)
    code, events, stderr, out = transcribe(tmp_path, wav, "piano", "--device", "cpu")
    assert code == 0, stderr
    doc = check_notes_file(out / "notes.piano.json", "piano")
    assert doc["tool"]["model"] == "Transkun v2" and doc["tool"]["device"] == "cpu"
    truth = json.loads((FIXTURES / "synth_waltz" / "truth.json").read_text())["parts"]["piano"]
    ref = [(n["start"], n["midi"]) for n in truth if n["start"] < 9.5]
    hit = sum(any(abs(n["start"] - s) < 0.05 and n["midi"] == m for n in doc["notes"]) for s, m in ref)
    assert hit >= 0.95 * len(ref)


@pytest.mark.skipif(shutil.which("uv") is None, reason="uv not on PATH (source scripts/env.sh)")
def test_result_validates_against_the_backend_schema(tmp_path, write_wav):
    """The real contract: overtone.schema.NotesFile in the backend's own environment."""
    wav = write_wav("bass.wav", render_notes(BASS_LINE, 4.0))
    code, _, stderr, out = transcribe(tmp_path, wav, "bass")
    assert code == 0, stderr
    check = ("import sys; from overtone.schema import NotesFile; from overtone.util import loads_strict; "
             "NotesFile.model_validate(loads_strict(open(sys.argv[1], 'rb').read())); print('ok')")
    env = {k: v for k, v in os.environ.items() if k not in ("VIRTUAL_ENV", "PYTHONPATH")}
    proc = subprocess.run(["uv", "run", "--project", str(PROJECT_ROOT / "backend"), "python", "-c", check,
                           str(out / "notes.bass.json")], capture_output=True, text=True, timeout=300, env=env,
                          cwd=PROJECT_ROOT)
    assert proc.returncode == 0 and proc.stdout.strip().endswith("ok"), proc.stderr
