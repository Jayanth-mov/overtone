"""Shared helpers for the vocals tool tests."""

from __future__ import annotations

import importlib.util
import sys
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pytest

TOOL_DIR = Path(__file__).resolve().parents[1]
ROOT = TOOL_DIR.parents[2]
FIXTURES = ROOT / "fixtures"
TEST_SONGS = ROOT / "data" / "test-songs"
HOP = 0.016


@dataclass
class Contour:
    """A synthetic SwiftF0-like track built segment by segment."""

    hz: list[float]
    conf: list[float]
    loud: list[float]

    @classmethod
    def empty(cls) -> "Contour":
        return cls([], [], [])

    def silence(self, seconds: float, loud: float = -90.0) -> "Contour":
        n = int(round(seconds / HOP))
        self.hz += [100.0] * n  # SwiftF0 reports some pitch even where unvoiced
        self.conf += [0.02] * n
        self.loud += [loud] * n
        return self

    def note(self, midi: float, seconds: float, loud: float = -20.0, conf: float = 0.95,
             vibrato_cents: float = 0.0, vibrato_hz: float = 5.5, glide_from: float | None = None,
             glide_s: float = 0.0, level=None) -> "Contour":
        n = int(round(seconds / HOP))
        t = np.arange(n) * HOP
        m = np.full(n, float(midi))
        if vibrato_cents:
            m += vibrato_cents / 100.0 * np.sin(2 * np.pi * vibrato_hz * t)
        if glide_from is not None and glide_s > 0:
            k = min(n, int(round(glide_s / HOP)))
            m[:k] = glide_from + (midi - glide_from) * (np.arange(k) / k)
        lv = np.full(n, float(loud)) if level is None else np.asarray(level(t), dtype=float)
        self.hz += list(440.0 * 2 ** ((m - 69) / 12))
        self.conf += [conf] * n
        self.loud += list(lv)
        return self

    def arrays(self) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        return np.array(self.hz), np.array(self.conf), np.array(self.loud)


@pytest.fixture
def contour() -> Contour:
    return Contour.empty()


@pytest.fixture
def out_dir(request) -> Path:
    """A fresh output folder on the project SSD (the internal disk is nearly full)."""
    import shutil

    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in request.node.name)[:80]
    path = ROOT / ".cache" / "vocals-tests" / safe
    if path.exists():
        shutil.rmtree(path, ignore_errors=True)
    path.mkdir(parents=True, exist_ok=True)
    yield path
    shutil.rmtree(path, ignore_errors=True)


def run_tool(*args: str, env: dict | None = None, timeout: float = 600):
    """Run ``python -m overtone_vocals <args>`` like the job runner does; returns (rc, events, stderr)."""
    import json
    import os
    import subprocess

    full_env = dict(os.environ)
    full_env.update(env or {})
    proc = subprocess.run([sys.executable, "-m", "overtone_vocals", *args], cwd=TOOL_DIR, env=full_env,
                          capture_output=True, text=True, timeout=timeout)
    events = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    return proc.returncode, events, proc.stderr


def whisper_installed() -> bool:
    from overtone_vocals import models

    return models.whisper_local(models.models_root(None)) is not None


def load_schema():
    """The backend's data contract (backend/overtone/schema.py), loaded without the backend env."""
    path = ROOT / "backend" / "overtone" / "schema.py"
    name = "overtone_schema_for_vocals_tests"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module
