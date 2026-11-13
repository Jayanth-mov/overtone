"""Runtime settings, resolved from the environment that ``scripts/env.sh`` sets up.

Everything that touches the machine (paths, binaries, limits, timeouts) lives here so tests
can build a :class:`Settings` pointing at a scratch data folder and fake tools.

Environment variables (all optional):

=============================  ==================================================  ==========================
Variable                       Meaning                                             Default
=============================  ==================================================  ==========================
``OVERTONE_ROOT``              project root                                        derived from this file
``OVERTONE_DATA_DIR``          song library root (``songs/`` lives inside)        ``<root>/data``
``OVERTONE_MODELS_DIR``        model weights                                       ``<root>/models``
``OVERTONE_TOOLS_DIR``         ML tool projects                                    ``<root>/backend/tools``
``OVERTONE_FRONTEND_DIST``     built frontend served at ``/``                      ``<root>/frontend/dist``
``OVERTONE_CACHE_DIR``         scratch space (setup logs)                          ``<root>/.cache``
``OVERTONE_FFMPEG``            ffmpeg binary                                       PATH, then /opt/homebrew/bin
``OVERTONE_FFPROBE``           ffprobe binary                                      PATH, then /opt/homebrew/bin
``OVERTONE_UV``                uv binary                                           PATH, then ``<root>/.tools/bin``
``OVERTONE_MLRUN``             one-model-at-a-time lock wrapper; ``none`` = off    ``<root>/scripts/mlrun``
``OVERTONE_TOOL_LAUNCHER``     ``uv`` (real) or ``python`` (tests: this Python)    ``uv``
``OVERTONE_MAX_UPLOAD_MB``     upload size limit                                   1024
``OVERTONE_MAX_DURATION_MIN``  longest accepted song                               30
``OVERTONE_TIMEOUT_SCALE``     multiplies every tool timeout                       1.0
``OVERTONE_STARTUP_TIMEOUT_S`` max wait for a tool's first output (lock + load)   3600
=============================  ==================================================  ==========================
"""

from __future__ import annotations

import os
import shutil
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Literal

HOMEBREW_BIN = Path("/opt/homebrew/bin")


def _default_root() -> Path:
    # backend/overtone/config.py -> project root is two levels above the package
    return Path(__file__).resolve().parents[2]


def _env_path(name: str, default: Path) -> Path:
    value = os.environ.get(name, "").strip()
    return Path(value).expanduser().resolve() if value else default


def _find_binary(env_name: str, exe: str, *extra_dirs: Path) -> str:
    explicit = os.environ.get(env_name, "").strip()
    if explicit:
        return explicit
    found = shutil.which(exe)
    if found:
        return found
    for d in extra_dirs:
        candidate = d / exe
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return exe  # let the subprocess call fail with a clear "not found"


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "") or default)
    except ValueError:
        return default


@dataclass(frozen=True)
class Settings:
    root: Path
    data_dir: Path
    models_dir: Path
    tools_dir: Path
    frontend_dist: Path
    cache_dir: Path
    ffmpeg: str
    ffprobe: str
    uv: str
    mlrun: str | None
    tool_launcher: Literal["uv", "python"] = "uv"
    max_upload_bytes: int = 1024 * 1024 * 1024
    max_duration_s: float = 30 * 60
    min_duration_s: float = 1.0
    timeout_scale: float = 1.0
    startup_timeout_s: float = 3600.0
    # A tool must exit soon after its final `result` event; one that lingers (a stuck thread
    # pool at interpreter exit, say) is stopped after this long and its validated results kept.
    result_exit_grace_s: float = 60.0
    kill_grace_s: float = 5.0
    sse_ping_s: float = 15.0
    lock_data_dir: bool = True
    resume_on_start: bool = True
    extra_tool_env: dict[str, str] = field(default_factory=dict)

    @property
    def songs_dir(self) -> Path:
        return self.data_dir / "songs"

    @property
    def setup_record(self) -> Path:
        """Written by ``scripts/setup.sh``: which tool set-ups succeeded and the model files they reported."""
        return self.models_dir / ".overtone-setup.json"

    @classmethod
    def from_env(cls) -> Settings:
        root = _env_path("OVERTONE_ROOT", _default_root())
        tools_bin = root / ".tools" / "bin"
        mlrun_env = os.environ.get("OVERTONE_MLRUN")
        if mlrun_env is None:
            mlrun: str | None = str(root / "scripts" / "mlrun")
        elif mlrun_env.strip().lower() in ("", "none", "off", "0"):
            mlrun = None
        else:
            mlrun = mlrun_env.strip()
        launcher = os.environ.get("OVERTONE_TOOL_LAUNCHER", "uv").strip().lower()
        return cls(
            root=root,
            data_dir=_env_path("OVERTONE_DATA_DIR", root / "data"),
            models_dir=_env_path("OVERTONE_MODELS_DIR", root / "models"),
            tools_dir=_env_path("OVERTONE_TOOLS_DIR", root / "backend" / "tools"),
            frontend_dist=_env_path("OVERTONE_FRONTEND_DIST", root / "frontend" / "dist"),
            cache_dir=_env_path("OVERTONE_CACHE_DIR", root / ".cache"),
            ffmpeg=_find_binary("OVERTONE_FFMPEG", "ffmpeg", HOMEBREW_BIN),
            ffprobe=_find_binary("OVERTONE_FFPROBE", "ffprobe", HOMEBREW_BIN),
            uv=_find_binary("OVERTONE_UV", "uv", tools_bin),
            mlrun=mlrun,
            tool_launcher="python" if launcher == "python" else "uv",
            max_upload_bytes=int(_env_float("OVERTONE_MAX_UPLOAD_MB", 1024) * 1024 * 1024),
            max_duration_s=_env_float("OVERTONE_MAX_DURATION_MIN", 30) * 60,
            timeout_scale=max(0.01, _env_float("OVERTONE_TIMEOUT_SCALE", 1.0)),
            startup_timeout_s=_env_float("OVERTONE_STARTUP_TIMEOUT_S", 3600.0),
        )

    def with_(self, **changes: object) -> Settings:
        return replace(self, **changes)  # type: ignore[arg-type]

    def tool_env(self) -> dict[str, str]:
        """Environment for tool subprocesses: ours, minus anything that would confuse ``uv run``."""
        env = dict(os.environ)
        for key in ("VIRTUAL_ENV", "PYTHONHOME", "PYTHONPATH", "UV_PROJECT_ENVIRONMENT", "CONDA_PREFIX",
                    "PYTHONSTARTUP", "__PYVENV_LAUNCHER__"):
            env.pop(key, None)
        # Same routing as scripts/env.sh, in case the server was started without sourcing it.
        cache = self.root / ".cache"
        defaults = {
            "OVERTONE_ROOT": str(self.root),
            "UV_PYTHON_PREFERENCE": "only-managed",
            "UV_CACHE_DIR": str(cache / "uv"),
            "UV_NO_CACHE": "1",
            "UV_LINK_MODE": "copy",
            "PIP_CACHE_DIR": str(cache / "pip"),
            "XDG_CACHE_HOME": str(cache / "xdg"),
            "MPLCONFIGDIR": str(cache / "matplotlib"),
            "NUMBA_CACHE_DIR": str(cache / "numba"),
            "PYTORCH_ENABLE_MPS_FALLBACK": "1",
            "TOKENIZERS_PARALLELISM": "false",
            "HF_HUB_DISABLE_TELEMETRY": "1",
            "DO_NOT_TRACK": "1",
        }
        for key, value in defaults.items():
            env.setdefault(key, value)
        env["OVERTONE_MODELS_DIR"] = str(self.models_dir)
        # Model caches always follow models_dir (as in env.sh): a global HF_HOME would download onto the
        # nearly full internal disk.
        env["HF_HOME"] = str(self.models_dir / "hf")
        env["TORCH_HOME"] = str(self.models_dir / "torch")
        env["OVERTONE_DATA_DIR"] = str(self.data_dir)
        env["PYTHONUNBUFFERED"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        path_parts = env.get("PATH", "").split(os.pathsep)
        for extra in (str(self.root / ".tools" / "bin"), str(HOMEBREW_BIN)):
            if extra not in path_parts:
                path_parts.append(extra)
        env["PATH"] = os.pathsep.join(p for p in path_parts if p)
        env.update(self.extra_tool_env)
        return env
