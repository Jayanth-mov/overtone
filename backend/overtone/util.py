"""Small shared helpers: atomic file writes, timestamps, slugs, strict JSON, exFAT-safe deletes.

The project lives on an exFAT volume.  Two quirks shape these helpers:

* macOS stores extended attributes in AppleDouble companions (``._name``) and deletes them
  together with ``name``.  ``shutil.rmtree`` lists both and then trips over the companion
  that has already vanished, so :func:`rmtree` ignores ``FileNotFoundError``.
* Every file, however small, occupies a full allocation cluster (1 MB), so callers should
  prefer fewer, larger files.
"""

from __future__ import annotations

import json
import math
import os
import re
import secrets
import shutil
import unicodedata
from collections.abc import Iterable, Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from pydantic import BaseModel


def utcnow_iso() -> str:
    """Current UTC time as ISO 8601 with milliseconds, e.g. ``2026-11-12T15:04:05.123Z``.

    One fixed format everywhere, so ISO strings also sort chronologically as plain text
    (the frontend orders songs by ``created_at`` string comparison).
    """
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


# --------------------------------------------------------------------------- #
# Files
# --------------------------------------------------------------------------- #


def is_hidden_name(name: str) -> bool:
    """True for dotfiles, which includes macOS AppleDouble companions (``._*``) and our temp files."""
    return name.startswith(".")


def visible_entries(directory: Path) -> Iterator[os.DirEntry[str]]:
    """``os.scandir`` without dotfiles / AppleDouble companions; empty if the directory is missing."""
    try:
        with os.scandir(directory) as it:
            for entry in it:
                if not is_hidden_name(entry.name):
                    yield entry
    except (FileNotFoundError, NotADirectoryError):
        return


def temp_sibling(path: Path, tag: str = "tmp") -> Path:
    """A hidden, unique path next to ``path`` (same volume, so ``os.replace`` is atomic)."""
    return path.with_name(f".{path.name}.{tag}-{os.getpid()}-{secrets.token_hex(4)}")


def atomic_write_bytes(path: Path, data: bytes, *, fsync: bool = True) -> None:
    """Write ``data`` to ``path`` atomically: write a hidden temp file, then rename it over ``path``."""
    tmp = temp_sibling(path)
    try:
        with open(tmp, "wb") as fh:
            fh.write(data)
            fh.flush()
            if fsync:
                os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        unlink_quiet(tmp)
        raise


def atomic_write_text(path: Path, text: str, *, fsync: bool = True) -> None:
    atomic_write_bytes(path, text.encode("utf-8"), fsync=fsync)


def atomic_write_json(path: Path, obj: Any, *, fsync: bool = True) -> None:
    """Atomically write a pydantic model or a plain JSON-able object."""
    if isinstance(obj, BaseModel):
        text = obj.model_dump_json(indent=1)
    else:
        text = json.dumps(obj, indent=1, ensure_ascii=False, allow_nan=False)
    atomic_write_text(path, text + "\n", fsync=fsync)


def unlink_quiet(path: Path) -> None:
    try:
        path.unlink()
    except FileNotFoundError:
        pass


def rmtree(path: Path) -> None:
    """Delete a directory tree; tolerant of AppleDouble companions vanishing mid-walk (exFAT)."""

    def onexc(_func: Any, _p: str, exc: BaseException) -> None:
        if isinstance(exc, FileNotFoundError):
            return
        raise exc

    if path.is_symlink() or path.is_file():
        unlink_quiet(path)
        return
    if path.exists():
        shutil.rmtree(path, onexc=onexc)


def remove_appledouble(root: Path) -> int:
    """Delete every AppleDouble companion (a regular file named ``._*``) under ``root``; returns how many.

    Inside a Python environment they are pure waste (1 MB each on this exFAT volume) and they break
    ``uv sync``: uninstalling a package leaves its folders "not empty".  Symlinks are not followed.
    """
    removed = 0
    stack = [root]
    while stack:
        try:
            it = os.scandir(stack.pop())
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            continue
        with it:
            for entry in it:
                try:
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(Path(entry.path))
                    elif entry.name.startswith("._") and entry.is_file(follow_symlinks=False):
                        os.unlink(entry.path)
                        removed += 1
                except FileNotFoundError:  # vanished with its main file
                    continue
    return removed


def tree_size(path: Path) -> int:
    """Total size in bytes of the regular files under ``path`` (0 if missing).

    macOS AppleDouble companions (``._name``, 4 KB each on exFAT) are metadata, not content,
    and are left out.
    """
    if path.is_file():
        return path.stat().st_size
    total = 0
    for dirpath, _dirs, files in os.walk(path):
        for name in files:
            if name.startswith("._"):
                continue
            try:
                total += os.stat(os.path.join(dirpath, name)).st_size
            except OSError:
                pass
    return total


# --------------------------------------------------------------------------- #
# JSON
# --------------------------------------------------------------------------- #


def _reject_constant(name: str) -> float:
    raise ValueError(f"non-finite number {name!r} is not valid JSON")


def loads_strict(text: str | bytes) -> Any:
    """``json.loads`` that rejects NaN / Infinity (Python's json accepts them by default)."""
    return json.loads(text, parse_constant=_reject_constant)


def all_finite(values: Iterable[float]) -> bool:
    return all(math.isfinite(v) for v in values)


# --------------------------------------------------------------------------- #
# Names
# --------------------------------------------------------------------------- #

_SLUG_STRIP = re.compile(r"[^a-z0-9]+")
SONG_ID_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$")


def slugify(text: str, max_len: int = 40) -> str:
    """ASCII, lower-case, hyphen-separated slug; ``"song"`` when nothing usable remains."""
    norm = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii").lower()
    slug = _SLUG_STRIP.sub("-", norm).strip("-")
    if len(slug) > max_len:
        cut = slug[:max_len]
        # prefer cutting at a word boundary when that keeps most of the text
        if "-" in cut[max_len // 2 :]:
            cut = cut[: cut.rfind("-")]
        slug = cut.strip("-")
    return slug or "song"


def new_song_id(title: str) -> str:
    """``<slug>-<6 hex>``: readable in URLs and folder listings, unique enough for one library."""
    return f"{slugify(title)}-{secrets.token_hex(3)}"


def is_valid_song_id(song_id: str) -> bool:
    return bool(SONG_ID_RE.match(song_id))


def title_from_filename(filename: str) -> str:
    """A display title from an upload's file name: no extension, underscores as spaces."""
    stem = Path(filename).stem if "." in filename else filename
    title = re.sub(r"[_\s]+", " ", stem).strip()
    return title or "Untitled"


def safe_download_name(title: str, ext: str) -> str:
    """A file name for ``Content-Disposition``: keeps Unicode letters, drops path/control characters."""
    cleaned = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', " ", title).strip().strip(".")
    cleaned = re.sub(r"\s+", " ", cleaned)[:120] or "overtone"
    return f"{cleaned}{ext}"
