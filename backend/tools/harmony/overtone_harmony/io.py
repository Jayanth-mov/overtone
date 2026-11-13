"""Small file helpers shared by the commands."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from . import TOOL_NAME, __version__


def read_json(path: Path) -> Any:
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"cannot read JSON from {path}: {exc}") from exc


def write_json(path: Path, data: Any) -> None:
    """Write JSON atomically (temp file + rename); NaN/Infinity are rejected."""
    path = Path(path)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False, indent=1) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def tool_info(model: str, device: str, elapsed_s: float) -> dict:
    return {"name": TOOL_NAME, "version": __version__, "model": model, "device": device,
            "elapsed_s": round(float(elapsed_s), 3)}
