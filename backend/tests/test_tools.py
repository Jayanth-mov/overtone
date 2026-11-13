"""Tool registry: availability, command lines (the exact spec §3.2 form), stage plans, validation."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from overtone.config import Settings
from overtone.library import SongPaths
from overtone.schema import BeatsFile, Song
from overtone.tools import ToolOutputError, ToolRegistry, separation_complete, validate_file

from .conftest import FAKE_TOOLS, copy_tools, make_wav


def _song(**kw: object) -> Song:
    return Song(id="x-abc123", title="X", filename="x.wav", created_at="2026-11-12T00:00:00.000Z", duration_s=100.0,
                **kw)  # type: ignore[arg-type]


def _paths(tmp_path: Path) -> SongPaths:
    paths = SongPaths(tmp_path / "song")
    paths.root.mkdir()
    paths.ensure_dirs()
    return paths


def test_status_reports_missing_and_ready(tmp_path: Path, settings: Settings) -> None:
    tools = copy_tools(tmp_path / "tools", ["rhythm"])
    (tools / "harmony").mkdir()
    (tools / "harmony" / "pyproject.toml").write_text("[project]\nname='x'\nversion='0'\n")
    reg = ToolRegistry(settings.with_(tools_dir=tools))
    assert reg.status("rhythm").available
    assert reg.status("notes").detail is not None and "missing" in reg.status("notes").detail  # type: ignore[operator]
    assert not reg.status("harmony").available and "__main__.py" in (reg.status("harmony").detail or "")
    # the real launcher also needs the tool's uv environment
    uv_reg = ToolRegistry(settings.with_(tools_dir=tools, tool_launcher="uv"))
    st = uv_reg.status("rhythm")
    assert not st.available and "scripts/setup.sh" in (st.detail or "")
    (tools / "rhythm" / ".venv").mkdir()
    assert uv_reg.status("rhythm").available


def test_command_line_matches_the_contract(settings: Settings, tmp_path: Path) -> None:
    real = settings.with_(tool_launcher="uv", mlrun="/proj/scripts/mlrun", uv="/proj/.tools/bin/uv",
                          tools_dir=Path("/proj/backend/tools"))
    cmd = ToolRegistry(real).command("rhythm", "beats", Path("/out"), ["--input", "/a.wav"])
    assert cmd == ["/proj/scripts/mlrun", "/proj/.tools/bin/uv", "run", "--project", "/proj/backend/tools/rhythm",
                   "python", "-m", "overtone_rhythm", "beats", "--out", "/out", "--input", "/a.wav"]
    no_lock = ToolRegistry(real.with_(mlrun=None)).command("notes", "transcribe", Path("/o"), [])
    assert no_lock[:2] == ["/proj/.tools/bin/uv", "run"]
    test_cmd = ToolRegistry(settings).command("notes", "transcribe", Path("/o"), ["--part", "bass"])
    assert test_cmd == [sys.executable, "-m", "overtone_notes", "transcribe", "--out", "/o", "--part", "bass"]


def test_only_model_steps_take_the_ml_lock(tmp_path: Path, settings: Settings) -> None:
    """`rhythm sections` and `harmony key` load no model: they must not queue behind the ML lock."""
    real = settings.with_(tool_launcher="uv", mlrun="/proj/scripts/mlrun", uv="/proj/.tools/bin/uv")
    reg = ToolRegistry(real)
    paths = _paths(tmp_path)
    make_wav(paths.audio, seconds=1.0)
    make_wav(paths.stem("vocals"), seconds=1.0)
    make_wav(paths.stem("piano"), seconds=1.0)
    song = _song()
    locks = {(s.tool, s.command): s.locked
             for stage in ("rhythm", "separate", "harmony", "melody", "lyrics", "notes")
             for s in reg.plan(stage, paths, song).steps}  # type: ignore[arg-type]
    assert locks == {("rhythm", "beats"): True, ("rhythm", "sections"): False, ("separate", "separate"): True,
                     ("harmony", "chords"): True, ("harmony", "key"): False, ("vocals", "melody"): True,
                     ("vocals", "lyrics"): True, ("notes", "transcribe"): True}
    assert reg.command("rhythm", "sections", Path("/o"), [], locked=False)[0] == "/proj/.tools/bin/uv"
    assert reg.command("rhythm", "beats", Path("/o"), [])[0] == "/proj/scripts/mlrun"  # locked by default
    assert ToolRegistry.needs_lock("vocals", "setup") and not ToolRegistry.needs_lock("harmony", "key")


def test_plans_follow_the_spec_table(tmp_path: Path, settings: Settings) -> None:
    reg = ToolRegistry(settings)
    paths = _paths(tmp_path)
    song = _song()
    # no audio yet: everything is skipped with a clear reason
    plan = reg.plan("rhythm", paths, song)
    assert plan.skip_reason and "ingest" in plan.skip_reason
    make_wav(paths.audio, seconds=1.0)

    rhythm = reg.plan("rhythm", paths, song)
    assert rhythm.skip_reason is None
    assert [(s.command, [o.filename for o in s.outputs]) for s in rhythm.steps] == [
        ("beats", ["beats.json"]), ("sections", ["sections.json"])]
    assert rhythm.steps[0].make_args() == ["--input", str(paths.audio)]
    assert rhythm.steps[1].make_args() == ["--input", str(paths.audio), "--beats", str(paths.analysis("beats"))]

    sep = reg.plan("separate", paths, song.model_copy(update={"options": song.options.model_copy(update={"quality": "fast"})}))
    assert sep.steps[0].make_args() == ["--input", str(paths.audio), "--quality", "fast"]

    harmony = reg.plan("harmony", paths, song)
    assert harmony.steps[0].make_args() == ["--input", str(paths.audio)]
    assert harmony.steps[1].make_args() == ["--input", str(paths.audio)]
    # optional inputs are passed once they exist (args are built right before running)
    make_wav(paths.stem("vocals"), seconds=1.0)
    paths.analysis("beats").write_text("{}")
    paths.analysis("chords").write_text("{}")
    assert harmony.steps[0].make_args() == ["--input", str(paths.audio), "--stems-dir", str(paths.stems_dir),
                                            "--beats", str(paths.analysis("beats"))]
    assert harmony.steps[1].make_args() == ["--input", str(paths.audio), "--chords", str(paths.analysis("chords"))]

    melody = reg.plan("melody", paths, song)
    assert melody.skip_reason is None and melody.steps[0].make_args() == ["--input", str(paths.stem("vocals"))]
    lyrics = reg.plan("lyrics", paths, song.model_copy(update={"options": song.options.model_copy(update={"language": "de"})}))
    assert lyrics.steps[0].make_args() == ["--input", str(paths.stem("vocals")), "--mix", str(paths.audio),
                                           "--language", "de"]
    assert "--language" not in reg.plan("lyrics", paths, song).steps[0].make_args()

    notes = reg.plan("notes", paths, song)
    assert notes.skip_reason and "piano, guitar or bass" in notes.skip_reason
    make_wav(paths.stem("bass"), seconds=1.0)
    make_wav(paths.stem("piano"), seconds=1.0)
    notes = reg.plan("notes", paths, song)
    assert [s.label for s in notes.steps] == ["piano", "bass"]  # canonical order, guitar absent
    assert notes.steps[1].make_args() == ["--input", str(paths.stem("bass")), "--part", "bass"]
    assert notes.steps[0].outputs[0].filename == "notes.piano.json"
    assert notes.steps[0].timeout_s == pytest.approx((300 + 8 * 100) * settings.timeout_scale)


def test_vocal_stages_need_the_vocals_stem(tmp_path: Path, settings: Settings) -> None:
    reg = ToolRegistry(settings)
    paths = _paths(tmp_path)
    make_wav(paths.audio, seconds=1.0)
    for stage in ("melody", "lyrics"):
        plan = reg.plan(stage, paths, _song())  # type: ignore[arg-type]
        assert plan.skip_reason and "vocals stem" in plan.skip_reason


def test_missing_tool_is_skipped_with_a_message(tmp_path: Path, settings: Settings) -> None:
    reg = ToolRegistry(settings.with_(tools_dir=copy_tools(tmp_path / "tools", ["rhythm"])))
    paths = _paths(tmp_path)
    make_wav(paths.audio, seconds=1.0)
    plan = reg.plan("harmony", paths, _song())
    assert plan.skip_reason and plan.skip_reason.startswith("The harmony tool is not installed")


def test_validate_file(tmp_path: Path) -> None:
    good = tmp_path / "beats.json"
    tool = {"name": "rhythm", "version": "1", "model": "m", "device": "cpu", "elapsed_s": 1.0}
    good.write_text(json.dumps({"tool": tool, "beats": [0.5, 1.0], "downbeats": [0.5]}))
    assert isinstance(validate_file(good, BeatsFile), BeatsFile)
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"tool": tool, "beats": "lots", "downbeats": [], "extra": 1}))
    with pytest.raises(ToolOutputError, match="BeatsFile contract"):
        validate_file(bad, BeatsFile)
    nan = tmp_path / "nan.json"
    nan.write_text('{"tool": %s, "beats": [NaN], "downbeats": []}' % json.dumps(tool))
    with pytest.raises(ToolOutputError, match="not valid JSON"):
        validate_file(nan, BeatsFile)
    with pytest.raises(ToolOutputError, match="missing"):
        validate_file(tmp_path / "nope.json", BeatsFile)


def test_separation_complete(tmp_path: Path) -> None:
    paths = _paths(tmp_path)
    tool = {"name": "separate", "version": "1", "model": "m", "device": "cpu", "elapsed_s": 1.0}
    paths.separation.write_text(json.dumps({"tool": tool, "stems": {"vocals": "vocals.wav"}, "sample_rate": 44100,
                                            "num_samples": 10}))
    assert not separation_complete(paths.separation)
    paths.stem("vocals").write_bytes(b"x")
    assert not separation_complete(paths.separation)  # peaks missing
    paths.peaks("vocals").write_text("{}")
    assert separation_complete(paths.separation)


def test_fake_tools_run_like_real_ones(tmp_path: Path, settings: Settings) -> None:
    """The fake rhythm tool, launched the way the job runner launches tools, honours the protocol."""
    reg = ToolRegistry(settings)
    audio = make_wav(tmp_path / "a.wav", seconds=2.0)
    out = tmp_path / "out"
    out.mkdir()
    cmd = reg.command("rhythm", "beats", out, ["--input", str(audio)])
    proc = subprocess.run(cmd, cwd=reg.cwd("rhythm"), env=settings.tool_env(), capture_output=True, check=True)
    events = [json.loads(line) for line in proc.stdout.decode().splitlines()]
    assert events[-1]["event"] == "result"
    assert BeatsFile.model_validate_json((out / "beats.json").read_text()).beats[:2] == [0.0, 0.5]
    assert reg.cwd("rhythm") == FAKE_TOOLS / "rhythm"
