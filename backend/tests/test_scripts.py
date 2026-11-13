"""Shell scripts: run.sh's "is the web app build stale?" check (run exactly as it appears in the script),
scripts/env.sh and scripts/clean-appledouble.sh."""

from __future__ import annotations

import os
import re
import subprocess
import time
from pathlib import Path

import pytest

from .conftest import ROOT


def _stale_check_script() -> str:
    """The staleness block of run.sh (from `stale=""` to its closing `fi`), under run.sh's shell options."""
    text = (ROOT / "run.sh").read_text()
    m = re.search(r'^  stale=""\n.*?^  fi\n', text, re.S | re.M)
    assert m, "run.sh no longer has the staleness block this test exercises"
    return 'set -euo pipefail\nFRONT="$1"\n' + m.group(0) + 'echo "stale=[$stale]"\n'


def _run(front: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["/bin/bash", "-c", _stale_check_script(), "run.sh", str(front)],
                          capture_output=True, text=True, timeout=60)


def test_stale_check_survives_many_newer_files_and_missing_paths(tmp_path: Path) -> None:
    """`find | head -n 1` under pipefail killed run.sh without a word (SIGPIPE, exit 141) once the
    list of newer sources outgrew the pipe buffer, and (exit 1) when a listed path was missing."""
    front = tmp_path / "frontend"
    (front / "dist").mkdir(parents=True)
    (front / "package.json").write_text("{}")
    (front / "dist" / "index.html").write_text("<!doctype html>")
    past = time.time() - 3600
    os.utime(front / "dist" / "index.html", (past, past))
    os.utime(front / "package.json", (past, past))
    # ~80 KB of newer paths (more than a pipe buffer) from only ~80 empty files: long names
    deep = front / "src"
    for i in range(3):
        deep = deep / (f"{i}-" + "x" * 200)
    deep.mkdir(parents=True)
    for i in range(80):
        (deep / (f"{i:03d}-" + "y" * 180 + ".tsx")).touch()
    # no public/, no index.html, no vite.config.ts, no tsconfig.json: those must not matter
    res = _run(front)
    assert res.returncode == 0, (res.returncode, res.stderr)
    assert res.stdout.startswith("stale=[sources changed (src/0-"), res.stdout

    now = time.time() + 5
    os.utime(front / "dist" / "index.html", (now, now))  # a build newer than every source
    res = _run(front)
    assert res.returncode == 0 and res.stdout.strip() == "stale=[]", (res.returncode, res.stdout, res.stderr)


# --------------------------------------------------------------------------- scripts/env.sh


def _sourced_env(shell: str, tmp_path: Path, **preset: str) -> dict[str, str]:
    """The environment after sourcing scripts/env.sh from ``shell`` (a clean environment + ``preset``)."""
    base = {"PATH": "/usr/bin:/bin", "HOME": os.environ.get("HOME", str(tmp_path)),
            "OVERTONE_DATA_DIR": str(tmp_path / "data")}
    res = subprocess.run([shell, "-c", '. "$1/scripts/env.sh" && env', shell, str(ROOT)], env={**base, **preset},
                         capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    return dict(line.split("=", 1) for line in res.stdout.splitlines() if "=" in line)


SHELLS = [s for s in ("/bin/bash", "/bin/zsh") if Path(s).exists()]


@pytest.mark.parametrize("shell", SHELLS)
def test_env_sh_keeps_chosen_folders_but_forces_the_cache_routing(shell: str, tmp_path: Path) -> None:
    env = _sourced_env(shell, tmp_path, OVERTONE_MODELS_DIR=str(tmp_path / "weights"), HF_HOME="/elsewhere/hf",
                       UV_CACHE_DIR="/elsewhere/uv", XDG_CACHE_HOME="/elsewhere/xdg", PYTORCH_ENABLE_MPS_FALLBACK="0")
    assert env["OVERTONE_ROOT"] == str(ROOT)
    assert env["OVERTONE_MODELS_DIR"] == str(tmp_path / "weights")  # chosen before sourcing: kept
    assert env["OVERTONE_DATA_DIR"] == str(tmp_path / "data")
    assert (tmp_path / "weights").is_dir()
    # model caches follow the models folder; cache routing always points at this SSD
    assert env["HF_HOME"] == str(tmp_path / "weights" / "hf")
    assert env["TORCH_HOME"] == str(tmp_path / "weights" / "torch")
    assert env["UV_CACHE_DIR"] == str(ROOT / ".cache" / "uv")
    assert env["XDG_CACHE_HOME"] == str(ROOT / ".cache" / "xdg")
    assert env["UV_LINK_MODE"] == "copy" and env["UV_NO_CACHE"] == "1"
    assert env["PYTORCH_ENABLE_MPS_FALLBACK"] == "0"  # a runtime default, not forced
    assert env["PATH"].split(":")[0] == str(ROOT / ".tools" / "bin")


@pytest.mark.parametrize("shell", SHELLS)
def test_env_sh_defaults(shell: str, tmp_path: Path) -> None:
    env = _sourced_env(shell, tmp_path)
    assert env["OVERTONE_MODELS_DIR"] == str(ROOT / "models")
    assert env["HF_HOME"] == str(ROOT / "models" / "hf")
    assert env["PYTORCH_ENABLE_MPS_FALLBACK"] == "1" and env["TOKENIZERS_PARALLELISM"] == "false"
    assert env["HF_HUB_DISABLE_TELEMETRY"] == "1" and env["DO_NOT_TRACK"] == "1"


# --------------------------------------------------------------------------- scripts/clean-appledouble.sh


def _appledouble(root: Path) -> list[Path]:
    return sorted(Path(d) / f for d, _, files in os.walk(root) for f in files if f.startswith("._"))


def test_clean_appledouble_script(tmp_path: Path) -> None:
    script = ROOT / "scripts" / "clean-appledouble.sh"
    venv = tmp_path / "env"
    (venv / "lib" / "pkg").mkdir(parents=True)
    (venv / "lib" / "._folder").mkdir()  # a folder named ._* is not an AppleDouble file
    for p in (venv / "lib" / "pkg" / "mod.py", venv / ".hidden", venv / "._lib", venv / "lib" / "._pkg",
              venv / "lib" / "pkg" / "._mod.py"):
        p.write_bytes(b"x")
    other = tmp_path / "other"
    other.mkdir()
    (other / "._x").write_bytes(b"x")
    # macOS may add companions of its own on this volume: count what is there rather than assume
    found = len(_appledouble(venv))
    assert found >= 3

    dry = subprocess.run([str(script), "--dry-run", str(venv)], capture_output=True, text=True, timeout=60)
    assert dry.returncode == 0, dry.stderr
    assert f"Found {found} AppleDouble" in dry.stdout and len(_appledouble(venv)) == found

    res = subprocess.run([str(script), str(venv), str(tmp_path / "missing")], capture_output=True, text=True,
                         timeout=60)
    assert res.returncode == 0, res.stderr
    assert f"Removed {found} AppleDouble (._*) files (about {found} MB" in res.stdout
    shown = venv.relative_to(ROOT) if venv.is_relative_to(ROOT) else venv  # shown relative to the project
    assert f"{found:8d}  {shown}\n" in res.stdout
    assert _appledouble(venv) == []
    assert (venv / "lib" / "pkg" / "mod.py").is_file() and (venv / ".hidden").is_file()
    assert (venv / "lib" / "._folder").is_dir()
    assert (other / "._x").is_file()  # only the folders given

    quiet = subprocess.run([str(script), "-q", str(other)], capture_output=True, text=True, timeout=60)
    assert quiet.returncode == 0 and quiet.stdout == "" and not (other / "._x").exists()
    assert subprocess.run([str(script), "--bogus"], capture_output=True, text=True).returncode == 2
