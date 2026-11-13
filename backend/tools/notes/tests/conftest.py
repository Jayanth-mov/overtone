"""Shared test helpers for the notes tool.

pytest's temporary folders go to ``<project>/.cache/notes/pytest`` instead of the system temp
folder: the internal disk is nearly full and the setup test copies ~56 MB of weights.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

TOOL_DIR = Path(__file__).resolve().parents[1]
PROJECT_ROOT = TOOL_DIR.parents[2]
FIXTURES = PROJECT_ROOT / "fixtures"


def pytest_configure(config: pytest.Config) -> None:
    if not config.option.basetemp:
        base = PROJECT_ROOT / ".cache" / "notes" / "pytest"
        base.parent.mkdir(parents=True, exist_ok=True)
        config.option.basetemp = str(base)


def run_tool(*args: str, env: dict[str, str] | None = None, timeout: float = 600) -> tuple[int, list[dict], str]:
    """Run ``python -m overtone_notes ...``; returns (exit code, stdout events, stderr)."""
    full_env = dict(os.environ)
    full_env.update(env or {})
    proc = subprocess.run([sys.executable, "-m", "overtone_notes", *args], cwd=TOOL_DIR, env=full_env,
                          capture_output=True, text=True, timeout=timeout)
    events = []
    for line in proc.stdout.splitlines():
        events.append(json.loads(line))  # every stdout line must be a JSON event
    return proc.returncode, events, proc.stderr


def harmonic_tone(midi: int, dur: float, sr: int, *, harmonics: int = 6, decay: float = 3.0) -> np.ndarray:
    """A plucked-string-like tone: harmonics 1..n with 1/k amplitudes, sharp attack, exponential decay."""
    t = np.arange(int(dur * sr)) / sr
    f0 = 440.0 * 2 ** ((midi - 69) / 12)
    tone = sum(np.sin(2 * np.pi * k * f0 * t) / k for k in range(1, harmonics + 1) if k * f0 < sr / 2)
    env = np.exp(-decay * t) * np.minimum(1.0, t / 0.003)
    fade = np.minimum(1.0, (dur - t) / 0.01)  # 10 ms release
    return (tone * env * fade).astype(np.float32)


def render_notes(notes: list[tuple[float, float, int]], total_s: float, sr: int = 44100, gain: float = 0.3,
                 **tone_kw) -> np.ndarray:
    """Mono signal with each (start, end, midi) rendered by :func:`harmonic_tone`."""
    out = np.zeros(int(total_s * sr), dtype=np.float32)
    for start, end, midi in notes:
        tone = harmonic_tone(midi, end - start, sr, **tone_kw)
        a = int(start * sr)
        out[a:a + tone.size] += tone[: max(0, out.size - a)]
    peak = float(np.abs(out).max()) or 1.0
    return out * (gain / peak)


@pytest.fixture
def write_wav(tmp_path: Path):
    def _write(name: str, signal: np.ndarray, sr: int = 44100, stereo: bool = True) -> Path:
        path = tmp_path / name
        data = np.stack([signal, signal], axis=1) if stereo and signal.ndim == 1 else signal
        sf.write(path, data, sr, subtype="PCM_16")
        return path

    return _write
