from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import uuid
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

TOOL_DIR = Path(__file__).resolve().parents[1]
ROOT = TOOL_DIR.parents[2]
FIXTURES = ROOT / "fixtures"
BACKEND = ROOT / "backend"


@pytest.fixture
def workdir():
    """A scratch folder inside the project's .cache (never the internal disk's TMPDIR)."""
    path = ROOT / ".cache" / "harmony" / "pytest" / uuid.uuid4().hex[:12]
    path.mkdir(parents=True)
    yield path
    shutil.rmtree(path, ignore_errors=True)


def synth_chords(chords: list[tuple[list[int], float]], sr: int = 44100, stereo: bool = True) -> np.ndarray:
    """Render chords (MIDI notes, seconds) as decaying harmonic tones; returns (samples, channels)."""
    out = []
    for notes, dur in chords:
        n = int(sr * dur)
        t = np.arange(n) / sr
        env = np.exp(-1.5 * t) * np.minimum(1.0, t / 0.01)
        y = np.zeros(n)
        for m in notes:
            f = 440.0 * 2 ** ((m - 69) / 12)
            for h in range(1, 6):
                if f * h < sr / 2:
                    y += (0.6 ** h) * np.sin(2 * np.pi * f * h * t)
        out.append(y * env)
    y = np.concatenate(out)
    y = 0.3 * y / max(np.abs(y).max(), 1e-9)
    return np.stack([y, y], axis=1) if stereo else y[:, None]


@pytest.fixture
def write_wav():
    def _write(path: Path, data: np.ndarray, sr: int = 44100) -> Path:
        sf.write(str(path), data.astype(np.float32), sr, subtype="PCM_16")
        return path

    return _write


def run_tool(*args: str, timeout: float = 600) -> tuple[int, list[dict], str]:
    """Run the tool as the backend does; returns (exit code, stdout events, stderr)."""
    env = dict(os.environ)
    env.pop("PYTHONPATH", None)
    proc = subprocess.run([sys.executable, "-m", "overtone_harmony", *args], cwd=TOOL_DIR, env=env,
                          capture_output=True, text=True, timeout=timeout)
    events = []
    for line in proc.stdout.splitlines():
        events.append(json.loads(line))  # every stdout line must be JSON
    return proc.returncode, events, proc.stderr


def weights_present() -> bool:
    from overtone_harmony import weights

    try:
        for model in weights.MODEL_NAMES:
            weights.require(weights.default_models_dir(), model)
    except weights.WeightsMissing:
        return False
    return True


def contract_models():
    """The backend's pydantic contract (backend/overtone/schema.py), if pydantic is installed."""
    pytest.importorskip("pydantic")
    if str(BACKEND) not in sys.path:
        sys.path.insert(0, str(BACKEND))
    from overtone import schema

    return schema
