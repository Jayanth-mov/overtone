"""Overtone ML tool "harmony": chord recognition and global key estimation (docs/spec.md §3.2-3.3).

Run as ``uv run --project backend/tools/harmony python -m overtone_harmony <command> --out <dir> ...``.
Commands: ``setup`` (download + verify weights), ``chords`` (chords.json), ``key`` (key.json).
"""

from __future__ import annotations

import sys
from pathlib import Path

TOOL_NAME = "harmony"
__version__ = "0.1.0"

# backend/tools/harmony/overtone_harmony/__init__.py -> backend/third_party (vendored model code).
THIRD_PARTY_DIR = Path(__file__).resolve().parents[3] / "third_party"


def ensure_third_party_on_path() -> None:
    """Make the vendored model packages (``btc_ismir19``, ``ismir2019_chord``) importable.

    They live in ``backend/third_party`` (shared vendoring location, spec §2.1) rather than in
    this uv project, so they are put on ``sys.path`` instead of being installed.
    """
    path = str(THIRD_PARTY_DIR)
    if not (THIRD_PARTY_DIR / "ismir2019_chord" / "__init__.py").is_file():
        raise RuntimeError(f"vendored model code not found in {THIRD_PARTY_DIR}")
    if path not in sys.path:
        sys.path.insert(0, path)
