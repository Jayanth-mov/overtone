"""Shared helpers for the rhythm tool tests.

Run the whole suite under the machine-wide ML lock (the beat model runs in subprocesses)::

    . scripts/env.sh && scripts/mlrun uv run --project backend/tools/rhythm pytest backend/tools/rhythm/tests -q

Tests marked ``model`` need the Beat This! checkpoints (``python -m overtone_rhythm setup``); they
are skipped, not failed, when the checkpoints are missing. Never call ``scripts/mlrun`` from a
test: the lock is already held by the pytest process and a nested call would wait forever.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

import numpy as np
import pytest

TOOL_DIR = Path(__file__).resolve().parents[1]
ROOT = TOOL_DIR.parents[2]
FIXTURES = ROOT / "fixtures"
TEST_SONGS = ROOT / "data" / "test-songs"
SYNTH = ("synth_pop", "synth_waltz")


def models_dir() -> Path:
    return Path(os.environ.get("OVERTONE_MODELS_DIR") or ROOT / "models")


def checkpoint_present(name: str = "final0") -> bool:
    from overtone_rhythm.models import CHECKPOINTS, checkpoint_path, verify

    return verify(checkpoint_path(models_dir(), CHECKPOINTS[name]), CHECKPOINTS[name], full=False) is None


requires_model = pytest.mark.skipif(not checkpoint_present(), reason="Beat This! final0 is not downloaded "
                                    "(run: python -m overtone_rhythm setup)")


def truth(name: str) -> dict:
    return json.loads((FIXTURES / name / "truth.json").read_text())


def bar_seconds(t: dict) -> float:
    return 60.0 / t["tempo_bpm"] * t["time_signature"]["numerator"]


def run_cli(*args: str, timeout: float = 600) -> tuple[int, list[dict], str]:
    """Run ``python -m overtone_rhythm`` like the job runner does; returns (exit, events, stderr).

    Asserts the protocol on the way: every stdout line is a JSON object with an ``event``.
    """
    env = dict(os.environ)
    env.setdefault("OVERTONE_MODELS_DIR", str(models_dir()))
    proc = subprocess.run([sys.executable, "-m", "overtone_rhythm", *args], cwd=TOOL_DIR, env=env,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=False)
    events = []
    for line in proc.stdout.decode("utf-8").splitlines():
        event = json.loads(line)  # raises if anything but JSON reached stdout
        assert isinstance(event, dict) and event.get("event") in {"progress", "log", "result", "error"}, line
        events.append(event)
    return proc.returncode, events, proc.stderr.decode("utf-8", "replace")


def result_files(events: list[dict]) -> list[str]:
    assert events, "no events"
    assert events[-1]["event"] == "result", events[-1]
    return events[-1]["files"]


@pytest.fixture(scope="session")
def beats_output(tmp_path_factory: pytest.TempPathFactory) -> Callable[[str], dict]:
    """beats.json for a synthetic fixture, produced once per session by the real CLI."""
    cache: dict[str, dict] = {}

    def get(name: str) -> dict:
        if name not in cache:
            out = tmp_path_factory.mktemp(f"beats-{name}")
            code, events, err = run_cli("beats", "--out", str(out), "--input", str(FIXTURES / name / "mix.flac"))
            assert code == 0, err[-2000:]
            files = result_files(events)
            assert files == [str(out / "beats.json")]
            cache[name] = json.loads((out / "beats.json").read_text())
            cache[name]["_path"] = str(out / "beats.json")
        return cache[name]

    return get


def boundary_hits(estimated: list[float], reference: list[float], window: float) -> tuple[int, int]:
    """(reference boundaries matched, estimated boundaries matched) within ``window`` seconds."""
    est, ref = np.asarray(estimated), np.asarray(reference)
    rec = sum(bool(len(est) and np.min(np.abs(est - r)) <= window) for r in ref)
    prec = sum(bool(len(ref) and np.min(np.abs(ref - e)) <= window) for e in est)
    return rec, prec
