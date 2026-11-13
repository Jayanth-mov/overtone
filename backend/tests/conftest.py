"""Shared fixtures for the backend core tests.

* ``tmp_path`` is overridden so test files live on the project SSD (``.cache/backend-tests``),
  never in ``$TMPDIR`` on the nearly full internal disk.
* ``settings`` points a fresh data folder at the fake tools in ``tests/fake_tools`` and runs
  them with this interpreter (no uv environments, no ML lock).
"""

from __future__ import annotations

import re
import secrets
import shutil
import time
from collections.abc import Callable, Iterator
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from overtone.config import Settings
from overtone.services import Services
from overtone.util import rmtree

ROOT = Path(__file__).resolve().parents[2]
FAKE_TOOLS = Path(__file__).resolve().parent / "fake_tools"
TEST_BASE = ROOT / ".cache" / "backend-tests"

# macOS writes "._name" AppleDouble companions next to every file on this exFAT volume: ignore them in
# this folder ("._*") and every subfolder ("**/._*"; pytest matches these against full paths, relative to
# this file).  Subfolder conftests must not redefine collect_ignore_glob (the nearest one wins).  The fake
# tools are subprocess fixtures, not tests.
collect_ignore_glob = ["._*", "**/._*", "fake_tools/*"]


def pytest_configure(config: pytest.Config) -> None:
    # Starlette suggests httpx2 for its TestClient; the backend env pins httpx (not ours to change).
    config.addinivalue_line("filterwarnings", "ignore:Using `httpx` with `starlette.testclient`")


@pytest.fixture
def tmp_path(request: pytest.FixtureRequest) -> Iterator[Path]:
    TEST_BASE.mkdir(parents=True, exist_ok=True)
    name = re.sub(r"[^A-Za-z0-9_-]+", "-", request.node.name)[:48]
    path = TEST_BASE / f"{name}-{secrets.token_hex(3)}"
    path.mkdir()
    yield path
    rmtree(path)


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return Settings.from_env().with_(
        data_dir=tmp_path / "data",
        models_dir=tmp_path / "models",
        tools_dir=FAKE_TOOLS,
        frontend_dist=tmp_path / "dist",
        cache_dir=tmp_path / "cache",
        tool_launcher="python",
        mlrun=None,
        kill_grace_s=2.0,
        sse_ping_s=0.3,
        extra_tool_env={},
    )


@pytest.fixture
def make_services() -> Iterator[Callable[[Settings], Services]]:
    started: list[Services] = []

    def make(s: Settings) -> Services:
        svc = Services.build(s)
        svc.start()
        started.append(svc)
        return svc

    yield make
    for svc in started:
        svc.stop()


def make_wav(
    path: Path,
    seconds: float = 3.0,
    sr: int = 44100,
    channels: int = 2,
    freq: float = 440.0,
    subtype: str = "PCM_16",
    amplitude: float = 0.5,
) -> Path:
    """A sine (slightly different per channel) with a little noise, as a WAV file."""
    n = int(round(seconds * sr))
    t = np.arange(n) / sr
    rng = np.random.default_rng(1)
    cols = [amplitude * np.sin(2 * np.pi * freq * (1 + 0.01 * c) * t) + 0.01 * rng.standard_normal(n)
            for c in range(channels)]
    data = np.stack(cols, axis=1).astype(np.float32)
    sf.write(str(path), data, sr, subtype=subtype)
    return path


def ffmpeg_encode(src: Path, dst: Path, *extra: str) -> Path:
    """Encode with ffmpeg (used to make mp3/flac test inputs with tags)."""
    import subprocess

    ffmpeg = Settings.from_env().ffmpeg
    subprocess.run([ffmpeg, "-hide_banner", "-v", "error", "-y", "-i", str(src), *extra, str(dst)], check=True)
    return dst


def wait_for(predicate: Callable[[], object], timeout: float = 30.0, interval: float = 0.05) -> object:
    deadline = time.monotonic() + timeout
    while True:
        value = predicate()
        if value:
            return value
        if time.monotonic() > deadline:
            raise AssertionError(f"condition not met within {timeout} s")
        time.sleep(interval)


def copy_tools(dst: Path, tools: list[str]) -> Path:
    """A tools folder with only some of the fake tools (to test 'not installed')."""
    dst.mkdir(parents=True, exist_ok=True)
    shutil.copy2(FAKE_TOOLS / "fakelib.py", dst / "fakelib.py")
    for tool in tools:
        shutil.copytree(FAKE_TOOLS / tool, dst / tool, ignore=shutil.ignore_patterns("._*", "__pycache__"))
    return dst
