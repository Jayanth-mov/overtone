"""JSON Lines protocol on stdout (spec §3.2).

stdout carries protocol events only: ``progress``, ``log``, ``result`` (last line on success)
and ``error`` (then a non-zero exit).  Everything else, including anything third-party code
prints, must go to stderr, which the job runner saves to ``logs/<stage>.log``.

:func:`claim_stdout` makes that hold even for libraries that ``print()`` or write to file
descriptor 1 from C code: it keeps a private duplicate of the real stdout for the protocol and
points fd 1 (and ``sys.stdout``) at stderr.
"""

from __future__ import annotations

import io
import json
import math
import os
import sys
import threading
import time
from typing import Any, TextIO


class Protocol:
    """Writes protocol events, one JSON object per line, flushed immediately."""

    def __init__(self, stream: TextIO) -> None:
        self._stream = stream
        self._lock = threading.Lock()
        self._last_progress = -1.0
        self._last_time = 0.0

    def _emit(self, event: dict[str, Any]) -> None:
        line = json.dumps(event, ensure_ascii=False, allow_nan=False)
        with self._lock:
            self._stream.write(line + "\n")
            self._stream.flush()

    def progress(self, progress: float, message: str, *, force: bool = False) -> None:
        """Report progress in 0..1.  Rate-limited (≥1 % or ≥0.5 s apart) unless ``force``."""
        p = 0.0 if not math.isfinite(progress) else min(1.0, max(0.0, float(progress)))
        now = time.monotonic()
        if not force and p < 1.0 and p - self._last_progress < 0.01 and now - self._last_time < 0.5:
            return
        self._last_progress, self._last_time = p, now
        self._emit({"event": "progress", "progress": round(p, 4), "message": message})

    def log(self, message: str, level: str = "info") -> None:
        self._emit({"event": "log", "level": level, "message": message})

    def result(self, files: list[str]) -> None:
        self._emit({"event": "result", "files": files})

    def error(self, message: str) -> None:
        self._emit({"event": "error", "message": message})


def claim_stdout() -> Protocol:
    """Reserve the process's stdout for protocol events and send all other output to stderr."""
    sys.stdout.flush()
    try:
        proto_fd = os.dup(1)
        os.dup2(2, 1)
    except OSError:  # no real file descriptors (embedded use): fall back to the Python objects
        stream = sys.stdout
        sys.stdout = sys.stderr
        return Protocol(stream)
    stream = io.TextIOWrapper(os.fdopen(proto_fd, "wb", buffering=0), encoding="utf-8", line_buffering=True,
                              write_through=True)
    sys.stdout = sys.stderr
    return Protocol(stream)


def eprint(*args: object) -> None:
    """Free-form diagnostics for the stage log."""
    print(*args, file=sys.stderr, flush=True)
