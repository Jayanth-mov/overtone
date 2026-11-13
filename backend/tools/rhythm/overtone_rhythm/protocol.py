"""The tool protocol (docs/spec.md §3.2): JSON Lines on stdout, one flushed event per line.

* ``{"event":"progress","progress":0.42,"message":"..."}``
* ``{"event":"log","level":"info","message":"..."}``
* ``{"event":"result","files":["/abs/path/beats.json"]}``: last line on success (exit 0)
* ``{"event":"error","message":"..."}``: then a non-zero exit code

stdout must carry nothing else, so :func:`claim_stdout` moves every other writer (Python
``print`` *and* native libraries writing to file descriptor 1) over to stderr, which the job
runner saves to ``logs/<stage>.log``.
"""

from __future__ import annotations

import json
import math
import os
import sys
import threading
from collections.abc import Iterable
from typing import IO, Callable

Reporter = Callable[[float, str], None]


class Emitter:
    """Writes protocol events to a text stream (the real stdout in production)."""

    def __init__(self, stream: IO[str] | None = None) -> None:
        self._stream = stream if stream is not None else sys.stdout
        self._lock = threading.Lock()
        self._last: float = 0.0

    def _emit(self, event: dict) -> None:
        line = json.dumps(event, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        with self._lock:
            self._stream.write(line + "\n")
            self._stream.flush()

    def progress(self, progress: float, message: str) -> None:
        p = float(progress)
        p = min(max(p, 0.0), 1.0) if math.isfinite(p) else 0.0
        p = max(p, self._last)  # never move the bar backwards
        self._last = p
        self._emit({"event": "progress", "progress": round(p, 4), "message": message})

    def log(self, message: str, level: str = "info") -> None:
        self._emit({"event": "log", "level": level, "message": message})

    def result(self, files: Iterable[os.PathLike | str]) -> None:
        self._emit({"event": "result", "files": [str(f) for f in files]})

    def error(self, message: str) -> None:
        self._emit({"event": "error", "message": message})

    def span(self, start: float, end: float) -> Reporter:
        """A reporter mapping 0..1 onto ``start..end`` of the overall progress bar."""

        def report(fraction: float, message: str) -> None:
            f = min(max(float(fraction), 0.0), 1.0)
            self.progress(start + (end - start) * f, message)

        return report


def claim_stdout() -> IO[str]:
    """Reserve the process's stdout for protocol events.

    Returns a private text stream on a duplicate of file descriptor 1, then points descriptor 1
    (and ``sys.stdout``) at stderr, so stray prints from PyTorch, warnings or C libraries can
    never corrupt the JSON Lines stream.
    """
    sys.stdout.flush()
    proto_fd = os.dup(1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return os.fdopen(proto_fd, "w", encoding="utf-8", buffering=1)
