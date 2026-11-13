"""Command-line contract (spec §3.2): JSON Lines on stdout, error events and exit codes."""

from __future__ import annotations

import json

import numpy as np
import pytest
import soundfile as sf

from conftest import models_dir, run_tool


def _assert_protocol(run) -> None:
    """stdout is JSON objects only, each with a known event type; the last is result or error."""
    assert run.events, f"no events; stderr:\n{run.stderr}"
    for ev in run.events:
        assert ev["event"] in {"progress", "log", "result", "error"}
        if ev["event"] == "progress":
            assert 0.0 <= ev["progress"] <= 1.0 and isinstance(ev["message"], str)
        if ev["event"] == "log":
            assert ev["level"] in {"debug", "info", "warning", "error"}
    last = run.events[-1]["event"]
    if run.returncode == 0:
        assert last == "result"
    else:
        assert last == "error"


def _raw(args: list[str]):
    """Run the tool with exactly ``args`` (no --out appended)."""
    import subprocess
    import sys

    from conftest import TOOL_DIR, ToolRun

    proc = subprocess.run([sys.executable, "-m", "overtone_separate", *args], cwd=TOOL_DIR, capture_output=True,
                          text=True, stdin=subprocess.DEVNULL)
    lines = [ln for ln in proc.stdout.splitlines() if ln.strip()]
    return ToolRun(proc.returncode, [json.loads(ln) for ln in lines], lines, proc.stderr, TOOL_DIR)


@pytest.mark.parametrize("args, text", [
    ([], "command is required"),
    (["separate", "--out", "x"], "required: --input"),
    (["separate", "--out", "x", "--input", "x.wav", "--quality", "ultra"], "invalid choice"),
    (["separate", "--out", "x", "--input", "x.wav", "--device", "gpu"], "invalid choice"),
    (["setup"], "required: --out"),
    (["frobnicate"], "invalid choice"),
])
def test_usage_errors_are_error_events(args, text) -> None:
    run = _raw(args)
    assert run.returncode == 2
    assert run.events[-1]["event"] == "error" and text in run.events[-1]["message"]
    _assert_protocol(run)


def test_help_goes_to_stderr_not_stdout() -> None:
    run = _raw(["separate", "--help"])
    assert run.returncode == 0 and run.events == [] and "--quality" in run.stderr


def test_missing_input_exits_3(work_dir) -> None:
    run = run_tool(["separate", "--input", str(work_dir / "nope.wav"), "--quality", "fast"], work_dir / "out")
    assert run.returncode == 3 and "not found" in run.error
    _assert_protocol(run)


def test_non_audio_input_exits_3(work_dir) -> None:
    bad = work_dir / "bad.wav"
    bad.write_bytes(b"RIFF....garbage")
    run = run_tool(["separate", "--input", str(bad), "--quality", "fast"], work_dir / "out")
    assert run.returncode == 3 and "bad.wav" in run.error
    _assert_protocol(run)


def test_unknown_model_exits_2(work_dir) -> None:
    sf.write(str(work_dir / "a.wav"), np.zeros((4410, 2), np.float32), 44100, subtype="PCM_16")
    run = run_tool(["separate", "--input", str(work_dir / "a.wav"), "--model", "nope"], work_dir / "out")
    assert run.returncode == 2 and "unknown model" in run.error


def test_missing_weights_with_no_download_exits_4(work_dir) -> None:
    sf.write(str(work_dir / "a.wav"), np.zeros((4410, 2), np.float32), 44100, subtype="PCM_16")
    run = run_tool(["separate", "--input", str(work_dir / "a.wav"), "--quality", "fast", "--no-download",
                    "--models-dir", str(work_dir / "empty-models")], work_dir / "out")
    assert run.returncode == 4 and "setup" in run.error
    _assert_protocol(run)


@pytest.mark.parametrize("quality, overlap", [("best", "0"), ("best", "1.5"), ("best", "10000000"), ("best", "inf"),
                                              ("best", "nan"), ("fast", "1"), ("fast", "-0.1"), ("fast", "nan")])
def test_bad_overlap_is_a_usage_error(work_dir, quality: str, overlap: str) -> None:
    """Checked before the input is read or a model loads (no traceback, exit 2)."""
    run = run_tool(["separate", "--input", str(work_dir / "missing.wav"), "--quality", quality,
                    "--overlap", overlap], work_dir / "out")
    assert run.returncode == 2 and "--overlap" in run.error, run.stderr
    _assert_protocol(run)


def test_out_must_be_a_folder(work_dir) -> None:
    (work_dir / "file").write_text("x")
    sf.write(str(work_dir / "a.wav"), np.zeros((4410, 2), np.float32), 44100, subtype="PCM_16")
    run = run_tool(["separate", "--input", str(work_dir / "a.wav")], work_dir / "file")
    assert run.returncode == 2 and "not a folder" in run.error


@pytest.mark.skipif(not (models_dir() / "separation" / "htdemucs" / "955717e8-8726e21a.th").is_file(),
                    reason="htdemucs weights not installed (run setup)")
def test_setup_fast_is_idempotent_and_reports_files(work_dir) -> None:
    run = run_tool(["setup", "--quality", "fast"], work_dir)
    assert run.returncode == 0, run.stderr
    _assert_protocol(run)
    files = run.result["files"]
    assert len(files) == 1 and files[0].endswith("separation/htdemucs/955717e8-8726e21a.th")
    progress = [e["progress"] for e in run.of("progress")]
    assert progress == sorted(progress) and progress[-1] == 1.0
