"""Shared fixtures for the score-builder tests.

Song folders are created under ``<project>/.cache/score-tests`` (never the
system temp dir: the internal disk is nearly full) and removed afterwards.
"""

from __future__ import annotations

import shutil
import uuid
from pathlib import Path

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[3]
CACHE = PROJECT_ROOT / ".cache" / "score-tests"


@pytest.fixture
def song_dir(request):
    """A fresh, empty song folder (with analysis/) that is deleted after the test."""
    name = f"{request.node.name[:40]}-{uuid.uuid4().hex[:8]}".replace("/", "_").replace("[", "_").replace("]", "")
    path = CACHE / name
    (path / "analysis").mkdir(parents=True, exist_ok=True)
    yield path
    shutil.rmtree(path, ignore_errors=True)
