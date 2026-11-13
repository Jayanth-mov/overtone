"""Subprocess control shared by media (ffmpeg) and the job runner (ML tools).

Every child runs in its own session / process group (``start_new_session=True``) so that
cancelling kills the whole tree: ``scripts/mlrun`` -> ``lockf`` -> ``uv run`` -> ``python``
-> whatever the tool spawns.
"""

from __future__ import annotations

import os
import signal
import subprocess
import threading


class Cancelled(Exception):
    """Raised inside a stage when its job has been cancelled."""


def kill_process_group(proc: subprocess.Popen[bytes], grace_s: float = 5.0) -> None:
    """SIGTERM the child's process group, then SIGKILL whatever is left after ``grace_s``."""
    try:
        pgid = os.getpgid(proc.pid)
    except ProcessLookupError:
        pgid = None
    if pgid is not None and pgid == proc.pid:
        _signal_group(pgid, signal.SIGTERM)
    elif proc.poll() is None:
        proc.terminate()
    try:
        proc.wait(timeout=grace_s)
    except subprocess.TimeoutExpired:
        pass
    # The leader may have exited while grandchildren linger; sweep the group either way.
    if pgid is not None and pgid == proc.pid:
        _signal_group(pgid, signal.SIGKILL)
    if proc.poll() is None:
        proc.kill()
        try:
            proc.wait(timeout=grace_s)
        except subprocess.TimeoutExpired:
            pass


def _signal_group(pgid: int, sig: int) -> None:
    try:
        os.killpg(pgid, sig)
    except (ProcessLookupError, PermissionError):
        pass


class CancelToken:
    """Cancellation flag for one job, which also kills the job's registered child processes."""

    def __init__(self, grace_s: float = 5.0) -> None:
        self._event = threading.Event()
        self._lock = threading.Lock()
        self._procs: set[subprocess.Popen[bytes]] = set()
        self._grace_s = grace_s
        self.reason = "Cancelled"

    @property
    def cancelled(self) -> bool:
        return self._event.is_set()

    def cancel(self, reason: str = "Cancelled") -> None:
        with self._lock:
            if not self._event.is_set():
                self.reason = reason
            self._event.set()
            procs = list(self._procs)
        for proc in procs:
            kill_process_group(proc, self._grace_s)

    def check(self) -> None:
        if self._event.is_set():
            raise Cancelled(self.reason)

    def wait(self, timeout: float) -> bool:
        return self._event.wait(timeout)

    def register(self, proc: subprocess.Popen[bytes]) -> None:
        with self._lock:
            self._procs.add(proc)
            already = self._event.is_set()
        if already:
            kill_process_group(proc, self._grace_s)

    def unregister(self, proc: subprocess.Popen[bytes]) -> None:
        with self._lock:
            self._procs.discard(proc)
