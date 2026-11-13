"""The long-lived objects of one server instance, wired together."""

from __future__ import annotations

import fcntl
import hashlib
import logging
import os
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from .config import Settings
from .events import EventHub
from .jobs import JobRunner
from .library import Library
from .media import DerivedMedia
from .system import SystemReporter
from .tools import ToolRegistry

log = logging.getLogger("overtone")


class DataDirInUse(RuntimeError):
    pass


class DataDirLock:
    """An exclusive ``flock`` per data folder, so two servers never run jobs on the same library.

    The lock file lives in the system temp folder (tiny; file locks are unreliable on exFAT)
    and is released automatically when the process exits, even after a crash.
    """

    def __init__(self, data_dir: Path) -> None:
        digest = hashlib.sha1(str(data_dir.resolve()).encode()).hexdigest()[:12]
        self.path = Path(tempfile.gettempdir()) / f"overtone-data-{digest}.lock"
        self.data_dir = data_dir
        self._fd: int | None = None

    def acquire(self) -> None:
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o644)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            try:
                holder = os.read(fd, 64).decode("ascii", "replace").strip() or "?"
            finally:
                os.close(fd)
            raise DataDirInUse(
                f"Another Overtone server (pid {holder}) is already using {self.data_dir}. "
                "Stop it first, or point this one at another folder with OVERTONE_DATA_DIR / --data-dir."
            ) from None
        os.ftruncate(fd, 0)
        os.write(fd, str(os.getpid()).encode())
        self._fd = fd

    def release(self) -> None:
        if self._fd is not None:
            try:
                fcntl.flock(self._fd, fcntl.LOCK_UN)
            finally:
                os.close(self._fd)
                self._fd = None


@dataclass
class Services:
    settings: Settings
    library: Library
    hub: EventHub
    registry: ToolRegistry
    derived: DerivedMedia
    jobs: JobRunner
    system: SystemReporter
    lock: DataDirLock | None = field(default=None)
    started: bool = False

    @classmethod
    def build(cls, settings: Settings) -> Services:
        library = Library(settings.data_dir)
        hub = EventHub()
        registry = ToolRegistry(settings)
        derived = DerivedMedia()
        jobs = JobRunner(settings, library, hub, registry, derived)
        return cls(settings=settings, library=library, hub=hub, registry=registry, derived=derived, jobs=jobs,
                   system=SystemReporter(settings, registry))

    def start(self) -> None:
        self.settings.data_dir.mkdir(parents=True, exist_ok=True)
        if self.settings.lock_data_dir:
            self.lock = DataDirLock(self.settings.data_dir)
            self.lock.acquire()
        try:
            self.library.open()
            self.jobs.start()
        except BaseException:
            if self.lock is not None:
                self.lock.release()
            raise
        self.started = True
        log.info("Overtone library: %s (%d songs)", self.settings.data_dir, len(self.library.ids()))

    def stop(self) -> None:
        if not self.started:
            return
        self.hub.close_all()
        self.jobs.stop()
        if self.lock is not None:
            self.lock.release()
        self.started = False
