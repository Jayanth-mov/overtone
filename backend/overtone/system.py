"""``GET /system``: disk space, tool availability and model status.

Model status comes from the record that ``scripts/setup.sh`` writes after running each tool's
``setup`` command (``models/.overtone-setup.json``: which set-ups succeeded and the model files
they reported).  Tools without a record fall back to the presence of ``models/<tool>/``.
Directory sizes are cached briefly because walking a model cache on exFAT is slow.
"""

from __future__ import annotations

import shutil
import threading
import time
from pathlib import Path
from typing import Any

from . import __version__
from .config import Settings
from .media import ffmpeg_version
from .schema import ModelStatus, SystemInfo, ToolStatus
from .tools import TOOL_NAMES, ToolRegistry
from .util import loads_strict, tree_size


# Folders under models/ where each tool keeps its weights, for tools that have not been through
# scripts/setup.sh yet (no record).  The separate tool uses models/separation/.
MODEL_DIRS: dict[str, tuple[str, ...]] = {
    "separate": ("separate", "separation"),
}


def read_setup_record(path: Path) -> dict[str, Any]:
    try:
        doc = loads_strict(path.read_bytes())
    except (OSError, ValueError):
        return {}
    tools = doc.get("tools") if isinstance(doc, dict) else None
    return tools if isinstance(tools, dict) else {}


class SystemReporter:
    def __init__(self, settings: Settings, registry: ToolRegistry, cache_s: float = 30.0) -> None:
        self.settings = settings
        self.registry = registry
        self.cache_s = cache_s
        self._lock = threading.Lock()
        self._cached: tuple[float, dict[str, ToolStatus], dict[str, ModelStatus]] | None = None

    def info(self) -> SystemInfo:
        data_dir = self.settings.data_dir
        usage = shutil.disk_usage(data_dir if data_dir.exists() else self.settings.root)
        with self._lock:
            if self._cached is None or time.monotonic() - self._cached[0] > self.cache_s:
                self._cached = (time.monotonic(), self._binaries(), self.model_status())
            _, binaries, models = self._cached
        tools = {name: self.registry.status(name) for name in TOOL_NAMES}
        tools.update(binaries)
        return SystemInfo(
            version=__version__,
            disk_free_bytes=usage.free,
            disk_total_bytes=usage.total,
            data_dir=str(self.settings.data_dir),
            models_dir=str(self.settings.models_dir),
            tools=tools,
            models=models,
        )

    def invalidate(self) -> None:
        with self._lock:
            self._cached = None

    def _binaries(self) -> dict[str, ToolStatus]:
        out = {}
        for name, binary in (("ffmpeg", self.settings.ffmpeg), ("ffprobe", self.settings.ffprobe)):
            version = ffmpeg_version(binary)
            out[name] = ToolStatus(
                available=version is not None,
                detail=version or f"{binary} not found: install ffmpeg (brew install ffmpeg)",
            )
        return out

    def model_status(self) -> dict[str, ModelStatus]:
        """Per pipeline tool: are its model weights present (setup record first, then its folder)?"""
        record = read_setup_record(self.settings.setup_record)
        models_dir = self.settings.models_dir
        out: dict[str, ModelStatus] = {}
        for tool in TOOL_NAMES:
            rec = record.get(tool)
            # Without a record, a folder counts only once it holds data: a download that has just
            # started leaves empty folders behind, which are not usable weights.
            sized = [(d, tree_size(d)) for d in (models_dir / n for n in MODEL_DIRS.get(tool, (tool,))) if d.is_dir()]
            tool_dir, dir_size = next(((d, s) for d, s in sized if s > 0), (models_dir / tool, 0))
            if isinstance(rec, dict) and rec.get("ok"):
                files = [self._resolve(models_dir, f) for f in rec.get("files") or [] if isinstance(f, str)]
                existing = [f for f in files if f.exists()]
                present = len(existing) == len(files)
                size = sum(tree_size(f) for f in existing)
                if not files:
                    size = dir_size
                path = self._common_parent(existing) or (tool_dir if dir_size else None)
                out[tool] = ModelStatus(present=present, path=str(path) if path else None, size_bytes=size or None)
            elif dir_size > 0:
                out[tool] = ModelStatus(present=True, path=str(tool_dir), size_bytes=dir_size)
            else:
                out[tool] = ModelStatus(present=False, path=None, size_bytes=None)
        return out

    @staticmethod
    def _resolve(models_dir: Path, name: str) -> Path:
        p = Path(name)
        return p if p.is_absolute() else models_dir / p

    @staticmethod
    def _common_parent(paths: list[Path]) -> Path | None:
        if not paths:
            return None
        parents = [p if p.is_dir() else p.parent for p in paths]
        common = parents[0]
        for p in parents[1:]:
            while common not in (p, *p.parents):
                common = common.parent
        return common
