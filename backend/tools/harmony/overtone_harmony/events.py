"""JSON Lines event protocol on stdout (spec §3.2).

stdout carries only one JSON object per line:

* ``{"event":"progress","progress":0.42,"message":"…"}``
* ``{"event":"log","level":"info","message":"…"}``
* ``{"event":"result","files":["…/chords.json"]}`` (last line on success, exit code 0)
* ``{"event":"error","message":"…"}`` (then a non-zero exit code)

Libraries (torch, librosa, numba…) sometimes print to stdout, which would corrupt the
protocol. :class:`EventStream` therefore keeps a private duplicate of file descriptor 1 for
events and points fd 1 (and ``sys.stdout``) at stderr, so any stray output lands in the
stage log instead.
"""

from __future__ import annotations

import json
import math
import os
import sys
from typing import Any, TextIO


class EventStream:
    def __init__(self, stream: TextIO | None = None, *, protect_stdout: bool = True) -> None:
        self._last_progress = 0.0
        if stream is not None:
            self._out: TextIO = stream
            return
        sys.stdout.flush()
        if protect_stdout:
            fd = os.dup(1)
            os.dup2(2, 1)
            self._out = os.fdopen(fd, "w", encoding="utf-8", buffering=1)
            sys.stdout = sys.stderr
        else:  # pragma: no cover - only used when embedding the tool
            self._out = sys.stdout

    def emit(self, event: str, **fields: Any) -> None:
        payload = {"event": event, **fields}
        line = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        try:
            self._out.write(line + "\n")
            self._out.flush()
        except BrokenPipeError:  # the job runner went away; nothing sensible left to do
            pass

    def progress(self, fraction: float, message: str | None = None) -> None:
        """Report overall progress in 0..1; it never goes backwards."""
        value = fraction if math.isfinite(fraction) else 0.0
        value = min(max(value, self._last_progress), 1.0)
        self._last_progress = value
        self.emit("progress", progress=round(value, 4), message=message)

    def log(self, message: str, level: str = "info") -> None:
        self.emit("log", level=level, message=message)

    def result(self, files: list[str]) -> None:
        self.emit("result", files=files)

    def error(self, message: str) -> None:
        self.emit("error", message=message)


class ProgressSpan:
    """Maps a sub-task's own 0..1 progress onto a slice [start, end] of the overall bar."""

    def __init__(self, events: EventStream, start: float, end: float) -> None:
        self.events = events
        self.start = start
        self.end = end

    def __call__(self, fraction: float, message: str | None = None) -> None:
        f = min(max(fraction, 0.0), 1.0)
        self.events.progress(self.start + (self.end - self.start) * f, message)

    def sub(self, start: float, end: float) -> ProgressSpan:
        width = self.end - self.start
        return ProgressSpan(self.events, self.start + width * start, self.start + width * end)
