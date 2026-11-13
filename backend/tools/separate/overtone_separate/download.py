"""Download and verify model weights into ``$OVERTONE_MODELS_DIR/separation/<model>/``.

* Each file is fetched to ``<name>.partial`` (resumed with an HTTP Range request when a
  previous attempt was interrupted), checked against its pinned size and SHA-256, and only
  then renamed to its final name.  A file that fails verification is deleted, and the next
  mirror is tried.
* ``verified.json`` in the separation folder remembers the size, mtime and hash of every
  file that passed verification, so later runs only re-hash a file when it has changed.
  ``setup`` always re-hashes (``force_verify=True``).
* Only the standard library is used; TLS uses the system CA bundle when Python has none.
"""

from __future__ import annotations

import hashlib
import json
import os
import ssl
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path

from .registry import ModelFile, ModelSpec

ProgressFn = Callable[[float, str], None]
LogFn = Callable[[str, str], None]

_MANIFEST = "verified.json"
_CHUNK = 1 << 20
_USER_AGENT = "overtone-separate/0.1 (model download)"


class DownloadError(RuntimeError):
    """A model file could not be downloaded or verified."""


def separation_dir(models_dir: Path) -> Path:
    return models_dir / "separation"


def model_dir(models_dir: Path, spec: ModelSpec) -> Path:
    return separation_dir(models_dir) / spec.id


def _ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    if not os.environ.get("SSL_CERT_FILE") and os.path.isfile("/etc/ssl/cert.pem"):
        # uv-managed CPython ships without a CA bundle on macOS; use the system one.
        ctx.load_verify_locations(cafile="/etc/ssl/cert.pem")
    return ctx


def sha256_file(path: Path, progress: Callable[[int], None] | None = None) -> str:
    h = hashlib.sha256()
    done = 0
    with open(path, "rb") as f:
        while True:
            buf = f.read(_CHUNK * 4)
            if not buf:
                break
            h.update(buf)
            done += len(buf)
            if progress:
                progress(done)
    return h.hexdigest()


class Manifest:
    """``verified.json``: {relative path: {size, mtime_ns, sha256}} of files that passed checks."""

    def __init__(self, root: Path) -> None:
        self.path = root / _MANIFEST
        try:
            data = json.loads(self.path.read_text())
            self.entries: dict[str, dict] = data.get("files", {}) if isinstance(data, dict) else {}
        except (OSError, ValueError):
            self.entries = {}

    @staticmethod
    def _key(root: Path, path: Path) -> str:
        return path.relative_to(root).as_posix()

    def is_verified(self, root: Path, path: Path, expected_sha: str) -> bool:
        entry = self.entries.get(self._key(root, path))
        if not entry:
            return False
        try:
            st = path.stat()
        except OSError:
            return False
        return (entry.get("sha256") == expected_sha and entry.get("size") == st.st_size
                and entry.get("mtime_ns") == st.st_mtime_ns)

    def record(self, root: Path, path: Path, sha: str) -> None:
        st = path.stat()
        self.entries[self._key(root, path)] = {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "sha256": sha}
        self.save()

    def forget(self, root: Path, path: Path) -> None:
        if self.entries.pop(self._key(root, path), None) is not None:
            self.save()

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(f".{self.path.name}.tmp")
        tmp.write_text(json.dumps({"version": 1, "files": self.entries}, indent=1, sort_keys=True))
        os.replace(tmp, self.path)


def _fetch(url: str, dest: Path, expected_size: int, progress: Callable[[int], None], timeout: float) -> bool:
    """Download ``url`` into ``dest`` (appending to a partial file when the server allows).

    Returns True when the result was resumed, i.e. it starts with bytes from an earlier
    attempt (possibly from another mirror or an older upload), False for a fresh download.
    """
    have = dest.stat().st_size if dest.exists() else 0
    if have > expected_size:
        dest.unlink()
        have = 0
    if have == expected_size:
        return True
    req = urllib.request.Request(url, headers={"User-Agent": _USER_AGENT})
    if have:
        req.add_header("Range", f"bytes={have}-")
    with urllib.request.urlopen(req, timeout=timeout, context=_ssl_context()) as resp:
        status = getattr(resp, "status", 200)
        mode = "ab"
        if have and status != 206:  # server ignored the range: start over
            have = 0
            mode = "wb"
        resumed = have > 0
        progress(have)
        with open(dest, mode) as out:
            while True:
                buf = resp.read(_CHUNK)
                if not buf:
                    break
                out.write(buf)
                have += len(buf)
                if have > expected_size:
                    raise DownloadError(f"{url} is larger than the expected {expected_size} bytes")
                progress(have)
    if have != expected_size:
        raise DownloadError(f"download from {url} stopped at {have} of {expected_size} bytes")
    return resumed


def ensure_file(root: Path, folder: Path, mf: ModelFile, manifest: Manifest, *, force_verify: bool,
                progress: ProgressFn, log: LogFn, attempts: int = 3, timeout: float = 60.0,
                allow_download: bool = True) -> Path:
    """Make sure ``folder/mf.name`` exists and matches its pinned hash; download if needed."""
    folder.mkdir(parents=True, exist_ok=True)
    final = folder / mf.name
    mb = mf.size / 1e6

    if final.is_file():
        if not force_verify and manifest.is_verified(root, final, mf.sha256):
            return final
        if final.stat().st_size == mf.size:
            progress(0.0, f"Verifying {mf.name}")
            digest = sha256_file(final, lambda done: progress(done / mf.size, f"Verifying {mf.name}"))
            if digest == mf.sha256:
                manifest.record(root, final, digest)
                return final
        log(f"{mf.name} is damaged or out of date (size or SHA-256 mismatch); downloading it again", "warning")
        manifest.forget(root, final)
        final.unlink()

    if not allow_download:
        raise DownloadError(f"{mf.name} is missing or damaged in {folder} and downloads are disabled "
                            "(run scripts/setup.sh)")
    partial = folder / f"{mf.name}.partial"
    if partial.is_file() and partial.stat().st_size >= mf.size:
        # A complete leftover of an earlier run (interrupted between download and rename):
        # use it if it verifies; otherwise drop it before it is mistaken for a bad mirror.
        if partial.stat().st_size == mf.size:
            progress(0.0, f"Verifying {mf.name}")
            digest = sha256_file(partial, lambda done: progress(done / mf.size, f"Verifying {mf.name}"))
            if digest == mf.sha256:
                os.replace(partial, final)
                manifest.record(root, final, digest)
                log(f"recovered {mf.name} from an earlier, complete download", "info")
                return final
        log(f"discarding a leftover partial download of {mf.name} that does not match its SHA-256", "warning")
        partial.unlink()

    errors: list[str] = []
    for url in mf.urls:
        for attempt in range(1, attempts + 1):
            started = time.monotonic()

            def on_bytes(done: int) -> None:
                elapsed = max(time.monotonic() - started, 1e-3)
                progress(done / mf.size, f"Downloading {mf.name} ({done / 1e6:.0f}/{mb:.0f} MB, "
                                          f"{done / 1e6 / elapsed:.1f} MB/s)")

            try:
                resumed = _fetch(url, partial, mf.size, on_bytes, timeout)
            except (urllib.error.URLError, OSError, TimeoutError, DownloadError) as exc:
                reason = getattr(exc, "reason", None) or exc
                errors.append(f"{url}: {reason}")
                log(f"download attempt {attempt} from {url} failed: {reason}", "warning")
                if isinstance(exc, urllib.error.HTTPError) and exc.code in (403, 404, 410):
                    break  # this mirror does not have the file; try the next one
                time.sleep(min(2.0 * attempt, 5.0))
                continue
            progress(1.0, f"Verifying {mf.name}")
            digest = sha256_file(partial)
            if digest != mf.sha256:
                partial.unlink(missing_ok=True)
                if resumed:
                    # The first bytes came from an earlier attempt (another mirror, an older
                    # upload): that does not condemn this mirror.  Fetch it again from scratch.
                    errors.append(f"{url}: resumed download failed SHA-256 verification")
                    log(f"{mf.name}: the resumed download failed verification; downloading it again "
                        f"from the start", "warning")
                    continue
                errors.append(f"{url}: SHA-256 mismatch ({digest[:12]}...)")
                log(f"{mf.name} from {url} failed verification (SHA-256 {digest}); discarding it", "warning")
                break
            os.replace(partial, final)
            manifest.record(root, final, digest)
            log(f"downloaded and verified {mf.name} ({mb:.0f} MB) from {url}", "info")
            return final
    detail = "; ".join(errors[-3:])
    raise DownloadError(f"could not download {mf.name} for the separation model ({detail}). "
                        "Check the internet connection, then run scripts/setup.sh")


def ensure_model(models_dir: Path, spec: ModelSpec, *, force_verify: bool, progress: ProgressFn,
                 log: LogFn, allow_download: bool = True) -> list[Path]:
    """Download/verify every file of ``spec``; returns their paths.  ``progress`` gets 0..1."""
    root = separation_dir(models_dir)
    folder = model_dir(models_dir, spec)
    manifest = Manifest(root)
    total = max(spec.download_size, 1)
    done_before = 0
    paths = []
    for mf in spec.files:
        base = done_before

        def sub(fraction: float, message: str, base: int = base, size: int = mf.size) -> None:
            progress((base + fraction * size) / total, message)

        paths.append(ensure_file(root, folder, mf, manifest, force_verify=force_verify, progress=sub, log=log,
                                 allow_download=allow_download))
        done_before += mf.size
    return paths


def missing_files(models_dir: Path, spec: ModelSpec) -> list[ModelFile]:
    folder = model_dir(models_dir, spec)
    return [mf for mf in spec.files if not (folder / mf.name).is_file()]
