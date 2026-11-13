"""JSON Lines protocol on stdout (docs/spec.md §3.2).

stdout carries protocol events only, one JSON object per line, flushed immediately::

    {"event":"progress","progress":0.42,"message":"Transcribing piano (segment 12/28)"}
    {"event":"log","level":"info","message":"..."}
    {"event":"result","files":["/abs/path/notes.piano.json"]}
    {"event":"error","message":"..."}

Libraries (PyTorch, ONNX Runtime, native code) sometimes print to stdout.  To keep the
protocol clean, :func:`claim_stdout` duplicates the real stdout file descriptor for the
emitter and then points fd 1 (and ``sys.stdout``) at stderr, so stray output lands in the
free-form stderr log instead of corrupting the event stream.
"""

from __future__ import annotations

import json
import math
import os
import sys
import threading
import time
from typing import IO, Any

LEVELS = ("debug", "info", "warning", "error")


def claim_stdout() -> IO[str]:
    """Return a private text stream for protocol events and redirect fd 1 to stderr."""
    sys.stdout.flush()
    fd = os.dup(1)
    stream = os.fdopen(fd, "w", encoding="utf-8", buffering=1, newline="\n")
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return stream


class Emitter:
    """Writes protocol events.  Thread-safe; progress events are throttled.

    ``progress`` is clamped to [0, 1] and never goes backwards, so a consumer can draw a
    monotonic bar even when several phases report into one range.
    """

    def __init__(self, stream: IO[str] | None = None, *, min_interval_s: float = 0.25,
                 echo_stderr: bool = True) -> None:
        self._stream = stream if stream is not None else sys.stdout
        self._lock = threading.Lock()
        self._min_interval = min_interval_s
        self._last_emit = 0.0
        self._last_progress = 0.0
        self._pending: tuple[float, str] | None = None
        self._echo = echo_stderr

    def _write(self, event: dict[str, Any]) -> None:
        line = json.dumps(event, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        with self._lock:
            self._stream.write(line + "\n")
            self._stream.flush()

    def _echo_line(self, text: str) -> None:
        if self._echo:
            try:
                sys.stderr.write(f"[notes] {text}\n")
                sys.stderr.flush()
            except (OSError, ValueError):  # stderr closed: nothing useful to do
                pass

    def progress(self, fraction: float, message: str, *, force: bool = False) -> None:
        if not math.isfinite(fraction):
            fraction = self._last_progress
        fraction = min(1.0, max(self._last_progress, float(fraction)))
        now = time.monotonic()
        if not force and now - self._last_emit < self._min_interval and fraction < 1.0:
            self._pending = (fraction, message)
            return
        self._pending = None
        self._last_emit = now
        self._last_progress = fraction
        self._write({"event": "progress", "progress": round(fraction, 4), "message": message})

    def flush_progress(self) -> None:
        """Emit a throttled progress update that is still waiting, if any."""
        if self._pending is not None:
            fraction, message = self._pending
            self.progress(fraction, message, force=True)

    def log(self, message: str, level: str = "info") -> None:
        if level not in LEVELS:
            level = "info"
        self._echo_line(f"{level}: {message}")
        self._write({"event": "log", "level": level, "message": message})

    def result(self, files: list[str]) -> None:
        self.flush_progress()
        self._write({"event": "result", "files": files})

    def error(self, message: str) -> None:
        self._echo_line(f"error: {message}")
        self._write({"event": "error", "message": message})


class ProgressRange:
    """Maps a sub-task's own 0..1 progress into [start, end] of the overall bar."""

    def __init__(self, emitter: Emitter, start: float, end: float) -> None:
        self.emitter = emitter
        self.start = start
        self.end = end

    def __call__(self, fraction: float, message: str, *, force: bool = False) -> None:
        fraction = min(1.0, max(0.0, fraction))
        self.emitter.progress(self.start + (self.end - self.start) * fraction, message, force=force)

    def sub(self, start: float, end: float) -> ProgressRange:
        span = self.end - self.start
        return ProgressRange(self.emitter, self.start + span * start, self.start + span * end)
