"""Beat This! checkpoints: where they live, how they are downloaded and verified.

Checkpoints are stored as ``$OVERTONE_MODELS_DIR/rhythm/beat_this-<name>.ckpt`` and loaded
from that path, so ``torch.hub``'s cache is never used. Every file is pinned by size and
SHA-256; a download goes to ``<file>.part`` and is renamed only after it verifies.

Quality levels (``--quality``): ``best`` = ``final0`` (78 MB, the paper's main model),
``fast`` = ``small0`` (8 MB, slightly less accurate). Both are MIT-licensed (code and weights),
https://github.com/CPJKU/beat_this.
"""

from __future__ import annotations

import hashlib
import http.client
import os
import ssl
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from . import __version__

BASE_URL = "https://cloud.cp.jku.at/public.php/dav/files/7ik4RrBKTS273gp"
MODEL_SUBDIR = "rhythm"


@dataclass(frozen=True)
class Checkpoint:
    name: str
    sha256: str
    size: int

    @property
    def url(self) -> str:
        return f"{BASE_URL}/{self.name}.ckpt"

    @property
    def filename(self) -> str:
        return f"beat_this-{self.name}.ckpt"

    @property
    def label(self) -> str:
        return f"Beat This! {self.name}"


CHECKPOINTS: dict[str, Checkpoint] = {
    "final0": Checkpoint("final0", "8c328b45f59d8dd3dff219253ff6a8d6482be57d0133a29140e2febbf8eb8331", 81_058_141),
    "small0": Checkpoint("small0", "6074be2c4d490c5f6101fcc374a1ec72ae93456e23bb6019783b849f5dc7d47b", 8_451_101),
}
QUALITY_CHECKPOINT = {"best": "final0", "fast": "small0"}


class ModelError(Exception):
    """A checkpoint is missing, corrupt or could not be downloaded."""


def resolve_models_dir(arg: str | os.PathLike | None) -> Path:
    """``--models-dir``, else ``$OVERTONE_MODELS_DIR``, else ``<project>/models``."""
    if arg:
        return Path(arg).expanduser().resolve()
    env = os.environ.get("OVERTONE_MODELS_DIR")
    if env:
        return Path(env).expanduser().resolve()
    # backend/tools/rhythm/overtone_rhythm/models.py -> project root is parents[4]
    return Path(__file__).resolve().parents[4] / "models"


def checkpoint_path(models_dir: Path, ckpt: Checkpoint) -> Path:
    return models_dir / MODEL_SUBDIR / ckpt.filename


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(4 << 20), b""):
            h.update(block)
    return h.hexdigest()


def verify(path: Path, ckpt: Checkpoint, *, full: bool) -> str | None:
    """None when ``path`` holds ``ckpt``; otherwise what is wrong. ``full`` also checks SHA-256."""
    try:
        size = path.stat().st_size
    except FileNotFoundError:
        return "not downloaded"
    if size != ckpt.size:
        return f"wrong size ({size} bytes, expected {ckpt.size})"
    if full:
        digest = sha256_of(path)
        if digest != ckpt.sha256:
            return f"checksum mismatch (sha256 {digest[:12]}..., expected {ckpt.sha256[:12]}...)"
    return None


def _ssl_context() -> ssl.SSLContext:
    # uv's standalone Python may not find the macOS trust store on its own; env.sh exports
    # SSL_CERT_FILE, and the system bundle is the fallback when it is not set.
    cafile = os.environ.get("SSL_CERT_FILE")
    if not cafile and Path("/etc/ssl/cert.pem").is_file():
        cafile = "/etc/ssl/cert.pem"
    return ssl.create_default_context(cafile=cafile) if cafile else ssl.create_default_context()


def download(ckpt: Checkpoint, dest: Path, on_progress: Callable[[float, str], None] | None = None,
             attempts: int = 3) -> None:
    """Download ``ckpt`` to ``dest`` (via ``dest.part``), verifying size and SHA-256."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    last_error = "unknown error"
    for attempt in range(1, attempts + 1):
        try:
            req = urllib.request.Request(ckpt.url, headers={"User-Agent": f"overtone-rhythm/{__version__}"})
            h = hashlib.sha256()
            got = 0
            with urllib.request.urlopen(req, timeout=60, context=_ssl_context()) as resp, open(part, "wb") as fh:
                total = int(resp.headers.get("Content-Length") or ckpt.size)
                last_report = 0.0
                while True:
                    block = resp.read(1 << 20)
                    if not block:
                        break
                    fh.write(block)
                    h.update(block)
                    got += len(block)
                    now = time.monotonic()
                    if on_progress and (now - last_report > 0.25 or got >= total):
                        last_report = now
                        on_progress(min(got / max(total, 1), 1.0),
                                    f"Downloading {ckpt.label} ({got / 1e6:.1f} of {total / 1e6:.1f} MB)")
            if got != ckpt.size:
                raise ModelError(f"incomplete download ({got} of {ckpt.size} bytes)")
            if h.hexdigest() != ckpt.sha256:
                raise ModelError("downloaded file failed its SHA-256 check")
            os.replace(part, dest)
            return
        # URLError and socket/SSL errors are OSErrors; a connection cut mid-body can also raise
        # http.client.IncompleteRead (an HTTPException, not an OSError). All are retried.
        except (OSError, http.client.HTTPException, ModelError) as exc:
            last_error = str(getattr(exc, "reason", None) or exc) or type(exc).__name__
            if attempt < attempts:
                time.sleep(2.0 * attempt)
        finally:
            part.unlink(missing_ok=True)  # never leave a partial file (no-op after the rename)
    raise ModelError(f"could not download {ckpt.label} from {ckpt.url}: {last_error}")


def ensure(models_dir: Path, name: str, *, full_verify: bool, allow_download: bool = True,
           on_progress: Callable[[float, str], None] | None = None) -> Path:
    """Path of a verified checkpoint, downloading it first when needed (and allowed)."""
    if name not in CHECKPOINTS:
        raise ModelError(f"unknown Beat This! checkpoint {name!r} (known: {', '.join(CHECKPOINTS)})")
    ckpt = CHECKPOINTS[name]
    path = checkpoint_path(models_dir, ckpt)
    problem = verify(path, ckpt, full=full_verify)
    if problem is None:
        return path
    if not allow_download:
        raise ModelError(f"{ckpt.label} is {problem} at {path}; run scripts/setup.sh")
    if path.exists():
        path.unlink()  # corrupt or truncated: fetch it again
    try:
        download(ckpt, path, on_progress)
    except ModelError as exc:
        raise ModelError(f"{exc}. The model is needed once; run scripts/setup.sh while online.") from exc
    return path
