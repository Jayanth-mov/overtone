"""Model weights: where they live, how they are downloaded and verified (``setup``).

* **Whisper large-v3-turbo (MLX)**: ``mlx-community/whisper-large-v3-turbo`` at a pinned
  revision, downloaded into the Hugging Face cache under ``<models-dir>/hf/hub`` (the same
  place ``HF_HOME=<models>/hf`` from ``scripts/env.sh`` points to).  ``setup`` checks the
  weights' size and SHA-256 once and records that in ``<models-dir>/vocals/verified.json``.
  At run time the snapshot is resolved locally first, so the tool works offline.
* **SwiftF0**: the ONNX model (~135 kB) ships inside the ``swift-f0`` wheel; ``setup``
  only checks that it loads and finds the pitch of a test tone.
"""

from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

import numpy as np

WHISPER_REPO = "mlx-community/whisper-large-v3-turbo"
WHISPER_REVISION = "a4aaeec0636e6fef84abdcbe3544cb2bf7e9f6fb"
WHISPER_FILES = {
    "config.json": None,
    "weights.safetensors": ("951ed3fc1203e6a62467abb2144a96ce7eafca8fa77e3704fdb8635ff3e7f8a6", 1613977612),
}


class ModelError(Exception):
    """Model weights are missing or broken."""


def models_root(arg: str | Path | None) -> Path:
    if arg:
        return Path(arg).expanduser()
    env = os.environ.get("OVERTONE_MODELS_DIR")
    if env:
        return Path(env).expanduser()
    # backend/tools/vocals/overtone_vocals/models.py -> project root
    return Path(__file__).resolve().parents[4] / "models"


def hf_cache(models_dir: Path) -> Path:
    return models_dir / "hf" / "hub"


def _repo_dir(models_dir: Path) -> Path:
    return hf_cache(models_dir) / ("models--" + WHISPER_REPO.replace("/", "--"))


def _snapshot_complete(path: Path) -> bool:
    for name, meta in WHISPER_FILES.items():
        f = path / name
        if not f.is_file():  # follows the cache's symlinks to the blobs
            return False
        if meta is not None and f.stat().st_size != meta[1]:
            return False
    return True


def whisper_local(models_dir: Path) -> Path | None:
    """The local snapshot folder of the pinned Whisper revision, if it is complete.

    Resolved directly in the cache layout (``snapshots/<revision>/``), without asking
    huggingface_hub, so it never touches the network and does not care about the repo's
    other files (README, .gitattributes), which are not downloaded.
    """
    path = _repo_dir(models_dir) / "snapshots" / WHISPER_REVISION
    return path if _snapshot_complete(path) else None


def _sha256(path: Path, on_bytes: Callable[[int], None] | None = None) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            block = fh.read(8 << 20)
            if not block:
                break
            h.update(block)
            if on_bytes:
                on_bytes(len(block))
    return h.hexdigest()


def _partial_bytes(root: Path) -> int:
    """Bytes in the cache's in-progress downloads (``*.incomplete``; symlinks not followed)."""
    total = 0
    for dirpath, _dirs, files in os.walk(root):
        for name in files:
            if name.startswith("._") or not name.endswith(".incomplete"):
                continue
            try:
                total += os.lstat(os.path.join(dirpath, name)).st_size
            except OSError:
                pass
    return total


def download_whisper(models_dir: Path, progress: Callable[[float, str], None]) -> Path:
    """Download the pinned Whisper snapshot (resumable), reporting byte progress."""
    from huggingface_hub import snapshot_download

    cache = hf_cache(models_dir)
    cache.mkdir(parents=True, exist_ok=True)
    repo_dir = _repo_dir(models_dir)
    total = sum(meta[1] for meta in WHISPER_FILES.values() if meta)
    result: dict[str, object] = {}

    def work() -> None:
        try:
            result["path"] = snapshot_download(WHISPER_REPO, revision=WHISPER_REVISION, cache_dir=str(cache),
                                               allow_patterns=list(WHISPER_FILES))
        except BaseException as exc:  # reported in the calling thread
            result["error"] = exc

    t = threading.Thread(target=work, name="whisper-download", daemon=True)
    t.start()
    started = time.monotonic()
    while t.is_alive():
        t.join(2.0)
        done = _partial_bytes(repo_dir) if repo_dir.exists() else 0
        elapsed = time.monotonic() - started
        progress(min(0.99, done / total),
                 f"Downloading Whisper large-v3-turbo ({done / 1e9:.2f} of {total / 1e9:.2f} GB, {elapsed:.0f} s)")
    if "error" in result:
        exc = result["error"]
        raise ModelError(f"Could not download {WHISPER_REPO}: {exc}") from exc  # type: ignore[misc]
    path = Path(str(result["path"]))
    if not _snapshot_complete(path):
        raise ModelError(f"Download of {WHISPER_REPO} is incomplete ({path})")
    return path


def ensure_whisper(models_dir: Path, progress: Callable[[float, str], None], allow_download: bool = True) -> Path:
    path = whisper_local(models_dir)
    if path is not None:
        return path
    if not allow_download:
        raise ModelError(f"Whisper weights are not installed under {hf_cache(models_dir)}; "
                         "run the vocals tool's setup (scripts/setup.sh) first")
    return download_whisper(models_dir, progress)


def _marker(models_dir: Path) -> Path:
    return models_dir / "vocals" / "verified.json"


def verify_whisper(models_dir: Path, path: Path, progress: Callable[[float, str], None]) -> None:
    """Check the weights' SHA-256 once; later calls only compare size and mtime."""
    weights = path / "weights.safetensors"
    sha, size = WHISPER_FILES["weights.safetensors"]  # type: ignore[misc]
    st = weights.stat()
    marker = _marker(models_dir)
    stamp = {"file": str(weights.resolve()), "size": st.st_size, "mtime": st.st_mtime, "sha256": sha,
             "revision": WHISPER_REVISION}
    try:
        if json.loads(marker.read_text()) == stamp:
            return
    except (OSError, ValueError):
        pass
    if st.st_size != size:
        raise ModelError(f"{weights} has {st.st_size} bytes, expected {size}")
    done = 0

    def on_bytes(n: int) -> None:
        nonlocal done
        done += n
        progress(done / size, f"Verifying Whisper weights ({done / 1e9:.2f} / {size / 1e9:.2f} GB)")

    digest = _sha256(weights.resolve(), on_bytes)
    if digest != sha:
        raise ModelError(f"{weights} is corrupt (sha256 {digest[:12]}..., expected {sha[:12]}...); "
                         f"delete {hf_cache(models_dir) / ('models--' + WHISPER_REPO.replace('/', '--'))} and run setup again")
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text(json.dumps(stamp, indent=1) + "\n")


@dataclass
class SwiftF0Check:
    hz: float
    confidence: float
    seconds: float


def check_swift_f0() -> SwiftF0Check:
    """Load SwiftF0 and track a 220 Hz test tone."""
    from . import f0

    sr = f0.SAMPLE_RATE
    t = np.arange(int(0.6 * sr)) / sr
    tone = (0.3 * np.sin(2 * np.pi * 220.0 * t) + 0.1 * np.sin(2 * np.pi * 440.0 * t)).astype(np.float32)
    started = time.monotonic()
    track = f0.track(tone, sr, threads=1)
    mid = slice(len(track.hz) // 4, 3 * len(track.hz) // 4)
    hz = float(np.median(track.hz[mid]))
    conf = float(np.median(track.confidence[mid]))
    if not (abs(1200 * np.log2(hz / 220.0)) < 20 and conf >= 0.5):
        raise ModelError(f"SwiftF0 self-test failed: a 220 Hz tone read as {hz:.1f} Hz (confidence {conf:.2f})")
    return SwiftF0Check(hz=hz, confidence=conf, seconds=time.monotonic() - started)
