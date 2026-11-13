"""Shared helpers for the separate tool's tests.

Fast tests (engine, audio I/O, downloads, CLI errors) need no model.  Tests marked ``slow``
run real separations; they hold the machine-wide ML lock (``scripts/mlrun``) around every
model run unless pytest itself already runs under ``scripts/mlrun``.

Large outputs go to ``<project>/.cache/separate/pytest/`` (never /tmp: the internal disk is
nearly full).  The folder of the latest run is kept for inspection.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

import pytest

collect_ignore_glob = ["._*"]  # exFAT AppleDouble files

TOOL_DIR = Path(__file__).resolve().parents[1]
PROJECT_ROOT = TOOL_DIR.parents[2]
FIXTURES = PROJECT_ROOT / "fixtures"
TEST_SONGS = PROJECT_ROOT / "data" / "test-songs"
CACHE = PROJECT_ROOT / ".cache" / "separate" / "pytest"
MLRUN = PROJECT_ROOT / "scripts" / "mlrun"
LOCK_PATH = "/tmp/overtone-ml.lock"


def models_dir() -> Path:
    return Path(os.environ.get("OVERTONE_MODELS_DIR") or PROJECT_ROOT / "models")


def _holding_ml_lock() -> bool:
    """True when an ancestor process is `lockf ... /tmp/overtone-ml.lock` (pytest under mlrun)."""
    try:
        import psutil
    except ImportError:  # pragma: no cover
        return False
    proc = psutil.Process()
    try:
        for parent in proc.parents():
            cmd = parent.cmdline()
            if cmd and cmd[0].endswith("lockf") and LOCK_PATH in cmd:
                return True
    except (psutil.Error, OSError):
        return False
    return False


HOLDS_LOCK = _holding_ml_lock()


@dataclass
class ToolRun:
    returncode: int
    events: list[dict]
    stdout_lines: list[str]
    stderr: str
    out_dir: Path
    elapsed_s: float = 0.0
    extra: dict = field(default_factory=dict)

    @property
    def result(self) -> dict | None:
        return self.events[-1] if self.events and self.events[-1].get("event") == "result" else None

    @property
    def error(self) -> str | None:
        errs = [e for e in self.events if e.get("event") == "error"]
        return errs[-1]["message"] if errs else None

    def of(self, kind: str) -> list[dict]:
        return [e for e in self.events if e.get("event") == kind]


def run_tool(args: list[str], out_dir: Path, *, heavy: bool = False, env: dict | None = None,
             timeout: float = 3600, prefix: list[str] | None = None) -> ToolRun:
    """Run ``python -m overtone_separate <args> --out <out_dir>`` like the backend does.

    ``heavy`` runs take the machine-wide ML lock (unless pytest already holds it);
    ``prefix`` goes right before the interpreter (e.g. ``/usr/bin/time -l``).
    """
    import time

    cmd = [*(prefix or []), sys.executable, "-m", "overtone_separate", *args, "--out", str(out_dir)]
    if heavy and not HOLDS_LOCK and MLRUN.exists():
        cmd = [str(MLRUN), *cmd]
    full_env = dict(os.environ)
    full_env.pop("PYTHONPATH", None)
    if env:
        full_env.update(env)
    started = time.monotonic()
    proc = subprocess.run(cmd, cwd=TOOL_DIR, env=full_env, capture_output=True, text=True, timeout=timeout,
                          stdin=subprocess.DEVNULL)
    elapsed = time.monotonic() - started
    lines = [ln for ln in proc.stdout.splitlines() if ln.strip()]
    events = []
    for ln in lines:
        events.append(json.loads(ln))  # any non-JSON stdout line is a protocol violation
    return ToolRun(proc.returncode, events, lines, proc.stderr, out_dir, elapsed)


def rmtree(path: Path) -> None:
    """shutil.rmtree for exFAT: deleting a file also deletes its "._" AppleDouble sidecar,
    which rmtree has already listed; ignore those vanished entries."""

    def onexc(func, p, exc):
        if not isinstance(exc, FileNotFoundError):
            raise exc

    if path.exists():
        shutil.rmtree(path, onexc=onexc)


@pytest.fixture
def work_dir(request) -> Path:
    """A fresh folder under .cache/separate/pytest/<test name>/ (kept after the test)."""
    safe = "".join(c if c.isalnum() or c in "-_." else "_" for c in request.node.name)[:80]
    path = CACHE / safe
    rmtree(path)
    path.mkdir(parents=True)
    return path


def pytest_configure(config) -> None:
    CACHE.mkdir(parents=True, exist_ok=True)
