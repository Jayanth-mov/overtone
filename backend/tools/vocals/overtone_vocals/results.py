"""Result files: the ``tool`` block every result carries, and atomic JSON writes."""

from __future__ import annotations

import json
import math
import os
from pathlib import Path
from typing import Any

from . import TOOL_NAME, __version__


def tool_info(model: str, device: str, elapsed_s: float) -> dict[str, Any]:
    return {"name": TOOL_NAME, "version": __version__, "model": model, "device": device,
            "elapsed_s": round(float(elapsed_s), 3)}


def _check_finite(obj: Any, path: str = "") -> None:
    """Refuse NaN/Infinity anywhere in the document (the backend parses strictly)."""
    if isinstance(obj, float):
        if not math.isfinite(obj):
            raise ValueError(f"non-finite number at {path or '(root)'}")
    elif isinstance(obj, dict):
        for k, v in obj.items():
            _check_finite(v, f"{path}.{k}" if path else str(k))
    elif isinstance(obj, (list, tuple)):
        for i, v in enumerate(obj):
            _check_finite(v, f"{path}[{i}]")


def write_json(path: Path, doc: dict[str, Any]) -> Path:
    """Write ``doc`` to ``path`` atomically (temp file in the same folder, then rename)."""
    _check_finite(doc)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            fh.write("\n")
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)
    return path
