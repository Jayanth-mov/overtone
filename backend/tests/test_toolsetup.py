"""scripts/setup.sh helper: runs each tool's `setup`, records model files, reports what is missing."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from overtone import toolsetup
from overtone.api import create_app
from overtone.config import Settings

from .conftest import copy_tools


@pytest.fixture
def setup_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    tools = copy_tools(tmp_path / "tools", ["rhythm", "vocals"])
    monkeypatch.setenv("OVERTONE_TOOLS_DIR", str(tools))
    monkeypatch.setenv("OVERTONE_MODELS_DIR", str(tmp_path / "models"))
    monkeypatch.setenv("OVERTONE_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("OVERTONE_TOOL_LAUNCHER", "python")
    monkeypatch.setenv("OVERTONE_MLRUN", "none")
    return tmp_path


def test_setup_runs_tools_and_records_models(setup_env: Path, capsys: pytest.CaptureFixture[str]) -> None:
    assert toolsetup.main([]) == 0
    out = capsys.readouterr().out
    assert "separate  missing" in out and "rhythm    ready" in out
    assert "Not installed yet: separate, harmony, notes" in out
    record = json.loads((setup_env / "models" / ".overtone-setup.json").read_text())
    rhythm = record["tools"]["rhythm"]
    assert rhythm["ok"] is True and rhythm["qualities"] == ["best", "fast"]
    assert sorted(Path(f).name for f in rhythm["files"]) == ["fake-best.bin", "fake-fast.bin"]
    assert "separate" not in record["tools"]
    assert (setup_env / "cache" / "setup" / "rhythm.log").is_file()

    # the API reports those models as present, the others as absent
    settings = Settings.from_env().with_(data_dir=setup_env / "data", frontend_dist=setup_env / "dist")
    with TestClient(create_app(settings)) as client:
        models = client.get("/api/system").json()["models"]
    assert models["rhythm"]["present"] is True and models["rhythm"]["size_bytes"] == 2048
    assert models["rhythm"]["path"] == str(setup_env / "models" / "rhythm")
    assert models["separate"] == {"present": False, "path": None, "size_bytes": None}


def test_setup_failure_and_check_mode(setup_env: Path, monkeypatch: pytest.MonkeyPatch,
                                      capsys: pytest.CaptureFixture[str]) -> None:
    monkeypatch.setenv("FAKE_MODE_SETUP", "fail")
    assert toolsetup.main(["--tools", "vocals", "--quality", "fast"]) == 1
    out = capsys.readouterr().out
    assert "FAIL fake failure in setup (exit 3)" in out and "Setup failed for: vocals" in out
    record = json.loads((setup_env / "models" / ".overtone-setup.json").read_text())
    assert record["tools"]["vocals"]["ok"] is False
    monkeypatch.delenv("FAKE_MODE_SETUP")
    assert toolsetup.main(["--check"]) == 0
    out = capsys.readouterr().out
    assert "vocals    TODO" in out and "models not set up" in out


def _gone(pid: int) -> bool:
    import os
    import subprocess

    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    stat = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return not stat or stat.startswith("Z")


def test_ctrl_c_stops_the_whole_setup_process_group(setup_env: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The setup command runs in its own session (mlrun -> lockf -> uv -> python), out of reach of
    the terminal's Ctrl-C: interrupting setup.sh must stop it, or it would keep the ML lock."""
    import os
    import signal
    import threading
    import time

    from overtone.tools import ToolRegistry

    pidfile = setup_env / "pids"
    monkeypatch.setenv("FAKE_MODE_SETUP", "hang")
    monkeypatch.setenv("FAKE_PIDFILE", str(pidfile))
    settings = Settings.from_env().with_(kill_grace_s=2.0)
    log = setup_env / "setup.log"

    def interrupt_when_running() -> None:
        deadline = time.monotonic() + 30
        while len(pidfile.read_text().split() if pidfile.exists() else []) < 2 and time.monotonic() < deadline:
            time.sleep(0.05)
        os.kill(os.getpid(), signal.SIGINT)  # what Ctrl-C does to `python -m overtone.toolsetup`

    threading.Thread(target=interrupt_when_running, daemon=True).start()
    with pytest.raises(KeyboardInterrupt):
        toolsetup.run_setup(settings, ToolRegistry(settings), "rhythm", "best", toolsetup.Console(), log)
    tool_pid, child_pid = map(int, pidfile.read_text().split())
    deadline = time.monotonic() + 10
    while not (_gone(tool_pid) and _gone(child_pid)) and time.monotonic() < deadline:
        time.sleep(0.1)
    assert _gone(tool_pid) and _gone(child_pid)


def test_check_reports_models_found_in_the_tools_folders(setup_env: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """--check agrees with GET /api/system: weights already in models/<tool>/ count as present."""
    (setup_env / "models" / "rhythm").mkdir(parents=True)
    (setup_env / "models" / "rhythm" / "beat_this.ckpt").write_bytes(b"\x00" * 2_000_000)
    assert toolsetup.main(["--check"]) == 0
    out = capsys.readouterr().out
    assert "- rhythm    OK        ready; models present in" in out and "2.0 MB" in out
    assert "- vocals    TODO      ready; models not set up" in out
    assert not (setup_env / "models" / ".overtone-setup.json").exists()  # --check changes nothing


FAKE_UV = """#!/bin/sh
# Fake `uv sync`: reports how many AppleDouble files it finds in .venv, then fails as told.
n=$(cat "$FAKE_UV_STATE" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_UV_STATE"
left=$(find "$PWD/.venv" -type f -name '._*' | wc -l | tr -d ' ')
echo "call $n: $left AppleDouble left; $*"
case "$FAKE_UV_FAIL" in
  race-once) [ "$n" = 1 ] || exit 0 ;;
  race) ;;
  other) echo "error: no solution found"; exit 1 ;;
  *) exit 0 ;;
esac
echo "error: Failed to install: foo-1.0-py3-none-any.whl (foo==1.0)"
echo "  Caused by: RECORD file doesn't match wheel contents: foo-1.0.data/scripts/._foo"
touch "$PWD/.venv/lib/._written-during-the-install"
exit 2
"""


@pytest.mark.parametrize("mode,ok,calls", [("race-once", True, 2), ("race", False, 2), ("other", False, 1),
                                           ("none", True, 1)])
def test_sync_env_cleans_appledouble_and_retries_the_macos_race(tmp_path: Path, settings: Settings, mode: str,
                                                                ok: bool, calls: int) -> None:
    uv = tmp_path / "uv"
    uv.write_text(FAKE_UV)
    uv.chmod(0o755)
    project = tmp_path / "tools" / "demo"
    (project / ".venv" / "lib" / "pkg").mkdir(parents=True)
    for name in ("._lib", "lib/._pkg", "lib/pkg/._mod.py"):
        (project / ".venv" / name).write_bytes(b"\x00\x05\x16\x07")
    (project / ".venv" / "lib" / "pkg" / "mod.py").write_text("x = 1\n")
    state = tmp_path / "calls"
    s = settings.with_(uv=str(uv), extra_tool_env={"FAKE_UV_STATE": str(state), "FAKE_UV_FAIL": mode})
    log = tmp_path / "sync.log"

    synced, message = toolsetup.sync_env(s, project, toolsetup.Console(), log)

    assert synced is ok, message
    assert int(state.read_text()) == calls
    text = log.read_text()
    assert "[overtone] removed " in text and "AppleDouble (._*) files from" in text
    for n in range(1, calls + 1):
        assert f"call {n}: 0 AppleDouble left; sync --project {project}" in text  # cleaned before every try
    if ok and calls == 2:
        assert "second attempt" in message
    if not ok:
        assert message.startswith("uv sync failed (exit ") and str(log) in message
    assert (project / ".venv" / "lib" / "pkg" / "mod.py").read_text() == "x = 1\n"


def test_remove_appledouble(tmp_path: Path) -> None:
    from overtone.util import remove_appledouble

    root = tmp_path / "venv"
    (root / "a" / "b").mkdir(parents=True)
    (root / "a" / "._dir").mkdir()
    for name in ("a/b/real.py", "a/._b", "a/b/._real.py", ".keep"):
        (root / name).write_bytes(b"x")
    found = sum(1 for d, _, files in os.walk(root) for f in files if f.startswith("._"))
    assert remove_appledouble(root) == found >= 2
    assert not [f for _, _, files in os.walk(root) for f in files if f.startswith("._")]
    assert (root / "a" / "b" / "real.py").is_file() and (root / ".keep").is_file() and (root / "a" / "._dir").is_dir()
    assert remove_appledouble(tmp_path / "missing") == 0
