"""Pipeline job runner (spec §3.1).

One background worker thread takes jobs from a FIFO queue and runs their stages strictly
one at a time, in ``STAGE_ORDER``.  Responsibilities:

* **Queue and dependencies.**  A job is ``(song, stages, forced stages)``.  Requests for a
  song that already has a queued job are merged into it.  Stages whose inputs are missing
  (no audio, no vocals stem, no piano/guitar/bass stem) or whose tool is not installed are
  marked ``skipped`` with a clear message; later stages still run.  When a stage's results
  change (a different stem set or separation model, a different beat grid), the stages that
  consume them are added to the job and re-run (see :data:`DEPENDENTS`), so nothing stays
  computed from inputs that no longer exist.
* **Skip-if-done.**  A tool stage only runs the invocations whose outputs are missing (plus
  the invocations that read their output, e.g. ``key`` after ``chords``), unless forced.
  The ``score`` stage always rebuilds (it is cheap).
* **Tool processes.**  Each invocation runs in its own process group with stdout parsed as
  JSON Lines (progress, log, result, error) and stderr appended to ``logs/<stage>.log``.
  Results are written to a private staging folder, validated against ``schema.py`` and only
  then moved into place.  Cancellation and timeouts kill the whole process group; a crashing
  tool only fails its stage.
* **Progressive score.**  After every analysis stage that produced files, ``score.json`` is
  rebuilt with ``overtone.score.build_score`` so the UI fills in progressively.
* **Bookkeeping and events.**  ``song.status``, ``stages``, ``stems`` and ``has_score`` are
  kept current in song.json; every change is published on the :class:`EventHub` for SSE.
* **Restarts.**  The queue is mirrored to ``$OVERTONE_DATA_DIR/queue.json``.  On startup,
  stages that a crash left ``running`` are marked ``error`` ("Interrupted") and the remaining
  pending stages are queued again.  A graceful shutdown instead puts the interrupted stage
  back to ``pending`` so it resumes on the next start.
"""

from __future__ import annotations

import itertools
import json
import logging
import os
import secrets
import shlex
import signal
import subprocess
import threading
import time
import traceback
from collections import deque
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path

from pydantic import BaseModel

from . import media
from .config import Settings
from .events import EventHub
from .library import Library, SongNotFound, SongPaths
from .media import DerivedMedia, MediaError
from .procs import Cancelled, CancelToken, kill_process_group
from .schema import (
    CANONICAL_STEMS,
    STAGE_ORDER,
    Score,
    ScoreOverrides,
    SeparationFile,
    Song,
    SongEvent,
    SongStatus,
    StageEvent,
    StageName,
    StageState,
    ToolInfo,
)
from .score import build_score
from .score.remap import remap_edits
from .tools import NOTE_PARTS, StagePlan, Step, ToolOutputError, ToolRegistry, read_separation, validate_file
from .util import atomic_write_json, atomic_write_text, loads_strict, rmtree, utcnow_iso

log = logging.getLogger("overtone.jobs")

ANALYSIS_STAGES: frozenset[StageName] = frozenset({"rhythm", "separate", "harmony", "melody", "lyrics", "notes"})
SHUTDOWN = "Server shutting down"
INTERRUPTED = "Interrupted: the server stopped while this step was running"
RESUME_MESSAGE = "Interrupted by shutdown; resumes when the server restarts"
KEPT_PREVIOUS = "Re-run cancelled; kept the previous results"
UP_TO_DATE = "Up to date (cached results)"
WAITING_MESSAGE = "waiting to start (another model may be running; models run one at a time)"
STARTING_MESSAGE = "starting the tool (its environment may be updating)"  # a step that takes no ML lock
WAITING_NOTICE_S = 3.0  # silence before a starting tool is reported as waiting

# Stages computed from another stage's results.  When those results change, the dependents run
# again (forced) in the same job; they always come later in STAGE_ORDER.
DEPENDENTS: dict[StageName, tuple[StageName, ...]] = {
    "rhythm": ("harmony",),  # chords are decoded on the beat grid (--beats)
    "separate": ("harmony", "melody", "lyrics", "notes"),  # --stems-dir, the vocals stem, piano/guitar/bass
}
# Messages for the dependents: (queued after the first results, queued after a change, kept on cancel)
_CASCADE_TEXT: dict[StageName, tuple[str, str, str]] = {
    "rhythm": ("Queued: the beat grid is ready", "Queued: the beat grid changed",
               "Cancelled: kept earlier results that predate the current beat grid; re-run to update"),
    "separate": ("Queued: the stems are ready", "Queued: the stems changed",
                 "Cancelled: kept earlier results that predate the current stems; re-run to update"),
}


def _cascade_message(stage: StageName, first: bool) -> str:
    return _CASCADE_TEXT[stage][0 if first else 1]


def _stale_message(stage: StageName) -> str:
    return _CASCADE_TEXT[stage][2]


class StepError(Exception):
    """One tool invocation failed; the message is shown to the user."""


@dataclass
class Job:
    song_id: str
    stages: set[StageName]
    forced: set[StageName]
    token: CancelToken
    seq: int
    finished: set[StageName] = field(default_factory=set)
    previous: dict[StageName, StageState] = field(default_factory=dict)  # states replaced when queued
    stale_after: dict[StageName, StageName] = field(default_factory=dict)  # dependent -> stage whose results changed

    def remaining(self) -> list[StageName]:
        return [s for s in STAGE_ORDER if s in self.stages and s not in self.finished]


@dataclass
class _Run:
    """Mutable state of one tool process, shared with its watchdog thread."""

    first_output_at: float | None = None
    timed_out: str | None = None
    result_files: list[str] | None = None
    result_at: float | None = None
    forced_exit: bool = False  # killed because it lingered after reporting its result
    waiting_noted: bool = False
    error: str | None = None
    stderr_tail: deque[bytes] = field(default_factory=lambda: deque(maxlen=64))


def _fmt_seconds(s: float) -> str:
    if s < 60:
        return f"{s:.1f} s"
    m, sec = divmod(int(round(s)), 60)
    return f"{m} min {sec:02d} s"


def _join_unique(items: Iterable[str | None]) -> str | None:
    seen: list[str] = []
    for item in items:
        if item and item not in seen:
            seen.append(item)
    return " + ".join(seen) or None


def _describe_exit(rc: int, detail: str | None) -> str:
    if rc < 0:
        try:
            name = signal.Signals(-rc).name
        except ValueError:
            name = f"signal {-rc}"
        what = f"the tool was killed by {name}" + (" (out of memory?)" if -rc == signal.SIGKILL else "")
    else:
        what = f"the tool exited with code {rc}"
    return f"{detail} ({what})" if detail else what


class JobRunner:
    def __init__(
        self,
        settings: Settings,
        library: Library,
        hub: EventHub,
        registry: ToolRegistry,
        derived: DerivedMedia,
    ) -> None:
        self.settings = settings
        self.library = library
        self.hub = hub
        self.registry = registry
        self.derived = derived
        self.queue_file = settings.data_dir / "queue.json"
        self._cv = threading.Condition()
        self._queue: deque[Job] = deque()
        self._current: Job | None = None
        self._current_stage: StageName | None = None
        self._carry_over: list[Job] = []  # jobs interrupted by shutdown, kept for queue.json
        self._thread: threading.Thread | None = None
        self._stopping = False
        self._seq = itertools.count(1)
        self._score_locks: dict[str, threading.Lock] = {}
        self._score_guard = threading.Lock()
        self._emit_at: dict[tuple[str, str], float] = {}
        self._persist_at: dict[tuple[str, str], float] = {}

    # ================================================================== lifecycle

    def start(self) -> None:
        self._recover()
        self._thread = threading.Thread(target=self._loop, name="overtone-jobs", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 20.0) -> None:
        """Stop the worker.  A running tool is killed; its stage resumes on the next start."""
        with self._cv:
            self._stopping = True
            current = self._current
            self._cv.notify_all()
        if current is not None:
            current.token.cancel(SHUTDOWN)
        if self._thread is not None:
            self._thread.join(timeout)
        with self._cv:
            self._persist_queue_locked()
        self.library.flush()

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def wait_idle(self, timeout: float = 60.0) -> bool:
        """Block until nothing is queued or running (used by tests and scripts)."""
        deadline = time.monotonic() + timeout
        with self._cv:
            while self._queue or self._current is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._cv.wait(remaining)
        return True

    # ================================================================== public API

    def activity(self, song_id: str) -> str | None:
        """``"running"``, ``"queued"`` or ``None``."""
        with self._cv:
            return self._activity_locked(song_id)

    def submit(self, song_id: str, stages: Iterable[StageName] | None = None, force: bool = False) -> Song:
        """Queue ``stages`` (default: the whole pipeline) for a song and return the updated record."""
        requested: set[StageName] = set(stages) if stages else set(STAGE_ORDER)
        paths = self.library.paths(song_id)
        self.library.get(song_id)  # 404 early
        with self._cv:
            if self._stopping:
                raise RuntimeError("The server is shutting down")
            job = self._enqueue_locked(song_id, requested, requested if force else set())
            running_stage = (
                self._current_stage if self._current is not None and self._current.song_id == song_id else None
            )
            activity = self._activity_locked(song_id)

            def mark(s: Song) -> None:
                for name in requested:
                    if name == running_stage:
                        continue  # the worker owns that state right now
                    state = s.stages[name]
                    if not force and name != "score" and state.status == "done" and self._outputs_exist(name, paths, s):
                        continue  # will be skipped as up to date: keep its record
                    if state.status != "pending":
                        job.previous.setdefault(name, state.model_copy())
                    s.stages[name] = StageState(status="pending", message="Queued")
                s.status = self._derive_status(s, activity)

            song = self.library.update(song_id, mark, notify=self._notify_song)
            self._cv.notify_all()
        return song

    def cancel(self, song_id: str, *, wait_s: float = 0.0) -> Song:
        """Cancel the song's running and queued work; optionally wait for the worker to let go of it."""
        self.library.get(song_id)
        with self._cv:
            removed = [j for j in self._queue if j.song_id == song_id]
            for job in removed:
                self._queue.remove(job)
                job.token.cancel()
            current = self._current if self._current is not None and self._current.song_id == song_id else None
            self._persist_queue_locked()
            self._cv.notify_all()
        if current is not None:
            current.token.cancel("Cancelled")
        for job in removed:
            self._settle_unstarted(job, job.remaining())
        if current is not None and wait_s > 0:
            deadline = time.monotonic() + wait_s
            with self._cv:
                while self._current is current:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    self._cv.wait(remaining)
        song = self._refresh_status(song_id)
        return song if song is not None else self.library.get(song_id)

    def rebuild_score(self, song_id: str, reason: str = "your edits") -> Song:
        """Rebuild score.json now (used after quick-fix overrides change)."""
        return self._rebuild_score(song_id, reason=reason)

    def remap_edits(self, song_id: str, song: Song, new: ScoreOverrides) -> ScoreOverrides:
        """``new`` with its chord/lyric edits moved from the saved score's ticks to the beat grid ``new``
        makes (see :mod:`overtone.score.remap`); cleared when there is no score to map them through."""
        with self._score_lock(song_id):  # score.json is not being rewritten meanwhile
            paths = self.library.paths(song_id)
            previous: Score | None = None
            try:
                previous = Score.model_validate_json(paths.score.read_bytes())
            except FileNotFoundError:
                pass
            except (OSError, ValueError):
                log.warning("Unreadable score.json for %s; clearing the chord and lyric edits", song_id)
            try:
                return remap_edits(paths.root, song, previous, new)
            except Exception:  # a builder bug: the edits could not be placed; do not keep them misplaced
                log.exception("Could not carry the edits of %s over to the new beat grid", song_id)
                return new.model_copy(update={"chord_edits": [], "lyric_edits": []})

    # ================================================================== queue internals

    def _enqueue_locked(self, song_id: str, stages: set[StageName], forced: set[StageName]) -> Job:
        for job in self._queue:
            if job.song_id == song_id:
                job.stages |= stages
                job.forced |= forced
                self._persist_queue_locked()
                return job
        job = Job(song_id=song_id, stages=set(stages), forced=set(forced),
                  token=CancelToken(self.settings.kill_grace_s), seq=next(self._seq))
        self._queue.append(job)
        self._persist_queue_locked()
        return job

    def _activity_locked(self, song_id: str) -> str | None:
        if self._current is not None and self._current.song_id == song_id:
            return "running"
        if any(j.song_id == song_id for j in self._queue):
            return "queued"
        return None

    @staticmethod
    def _derive_status(song: Song, activity: str | None) -> SongStatus:
        if activity == "running":
            return "processing"
        if activity == "queued":
            return "queued"
        return "ready" if song.stages["ingest"].status == "done" else "error"

    def _persist_queue_locked(self) -> None:
        jobs = [*self._carry_over, *([self._current] if self._current is not None else []), *self._queue]
        entries = []
        for job in jobs:
            remaining = job.remaining()
            if remaining:
                entries.append({"song_id": job.song_id, "stages": remaining,
                                "forced": [s for s in remaining if s in job.forced]})
        try:
            if entries:
                atomic_write_json(self.queue_file, {"version": 1, "jobs": entries}, fsync=False)
            elif self.queue_file.exists():
                self.queue_file.unlink()
        except OSError as exc:  # never fail a request because the mirror could not be written
            log.warning("Could not write %s: %s", self.queue_file, exc)

    def _load_queue_file(self) -> list[tuple[str, list[StageName], list[StageName]]]:
        try:
            doc = loads_strict(self.queue_file.read_bytes())
        except FileNotFoundError:
            return []
        except (OSError, ValueError) as exc:
            log.warning("Ignoring unreadable %s: %s", self.queue_file, exc)
            return []
        out = []
        for entry in doc.get("jobs", []) if isinstance(doc, dict) else []:
            try:
                stages = [s for s in entry["stages"] if s in STAGE_ORDER]
                forced = [s for s in entry.get("forced", []) if s in stages]
                out.append((str(entry["song_id"]), stages, forced))
            except (KeyError, TypeError):
                continue
        return out

    def _recover(self) -> None:
        """Fix up records after a restart and queue unfinished work again."""
        saved: dict[str, list[tuple[list[StageName], list[StageName]]]] = {}
        for song_id, stages, forced in self._load_queue_file():
            saved.setdefault(song_id, []).append((stages, forced))
        now = utcnow_iso()
        for song in self.library.list():
            paths = self.library.paths(song.id)

            def fix(s: Song, paths: SongPaths = paths) -> None:
                for name in STAGE_ORDER:
                    st = s.stages[name]
                    if st.status == "running":
                        s.stages[name] = st.model_copy(update={
                            "status": "error", "error": INTERRUPTED, "message": "Interrupted", "finished_at": now})
                s.stems = paths.available_stems()
                s.has_score = paths.score.is_file()

            try:
                song = self.library.update(song.id, fix)
            except Exception as exc:  # a broken record must not stop the server from starting
                log.warning("Could not recover song %s: %s", song.id, exc)
                continue
            pending = {n for n in STAGE_ORDER if song.stages[n].status == "pending"}
            with self._cv:
                if self.settings.resume_on_start and pending:
                    if song.id in saved:
                        for stages, forced in saved[song.id]:
                            todo = set(stages) & pending
                            if todo:
                                self._enqueue_locked(song.id, todo, set(forced) & todo)
                    elif song.status in ("queued", "processing"):
                        self._enqueue_locked(song.id, pending, set())
                activity = self._activity_locked(song.id)
                self.library.update(song.id, lambda s, a=activity: setattr(s, "status", self._derive_status(s, a)))
            if activity:
                log.info("Resuming unfinished work for %s", song.id)
        with self._cv:
            self._persist_queue_locked()

    # ================================================================== worker

    def _loop(self) -> None:
        while True:
            with self._cv:
                while not self._queue and not self._stopping:
                    self._cv.wait()
                if self._stopping:
                    return
                job = self._queue.popleft()
                self._current = job
                self._persist_queue_locked()
            try:
                self._run_job(job)
            except Exception:  # the worker must survive anything a job does
                log.exception("Job for %s failed unexpectedly", job.song_id)
            with self._cv:
                stopping = self._stopping
                if stopping:
                    self._carry_over.append(job)  # its remaining stages resume on the next start
                self._current = None
                self._current_stage = None
                self._persist_queue_locked()
                self._cv.notify_all()
            if not stopping:
                try:
                    self._refresh_status(job.song_id)
                except Exception:  # e.g. a full disk: log it, keep serving the queue
                    log.exception("Could not update the status of %s", job.song_id)

    def _run_job(self, job: Job) -> None:
        if self._refresh_status(job.song_id) is None:
            return  # deleted while queued
        for stage in STAGE_ORDER:
            if stage not in job.stages or stage in job.finished:
                continue
            if job.token.cancelled:
                break
            with self._cv:
                self._current_stage = stage
            changed = False
            before: object = None
            try:
                if stage in DEPENDENTS:
                    before = self._fingerprint(stage, self.library.paths(job.song_id))
                changed = self._run_stage(job, stage)
            except SongNotFound:
                return
            except Exception as exc:
                log.exception("Stage %s of %s failed", stage, job.song_id)
                try:
                    self._log_exception(self.library.paths(job.song_id), stage, exc)
                    self._fail_stage(job.song_id, stage, f"Internal error: {exc}")
                except SongNotFound:
                    return
            finally:
                with self._cv:
                    if not (job.token.cancelled and job.token.reason == SHUTDOWN):
                        job.finished.add(stage)
                    self._current_stage = None
                    self._persist_queue_locked()
            if changed and stage in DEPENDENTS and not job.token.cancelled:
                try:
                    after = self._fingerprint(stage, self.library.paths(job.song_id))
                    if after is not None and after != before:
                        self._cascade(job, stage, first=before is None)
                except SongNotFound:
                    return
                except Exception:  # never turn a finished stage into a failure over bookkeeping
                    log.exception("Could not queue the stages that depend on %s of %s", stage, job.song_id)
            if changed and stage in ANALYSIS_STAGES and job.token.reason != SHUTDOWN:
                try:
                    self._rebuild_score(job.song_id, reason=stage)
                except SongNotFound:
                    return
        if job.token.cancelled and job.token.reason != SHUTDOWN:
            self._settle_unstarted(job, job.remaining())

    @staticmethod
    def _fingerprint(stage: StageName, paths: SongPaths) -> object:
        """What the dependents of ``stage`` consume, to tell whether a re-run changed it.

        Only the musical content counts (``tool.elapsed_s`` differs on every run): the beat
        grid for ``rhythm``; the separation model and stem set for ``separate`` (the same model
        on the same audio yields the same stems, so re-running it does not ripple further).
        """
        if stage == "rhythm":
            try:
                doc = loads_strict(paths.analysis("beats").read_bytes())
                return tuple(doc["beats"]), tuple(doc["downbeats"])
            except (OSError, ValueError, KeyError, TypeError):
                return None
        if stage == "separate":
            sep = read_separation(paths.separation)
            return None if sep is None else (sep.tool.name, sep.tool.version, sep.tool.model, tuple(sorted(sep.stems)))
        return None

    def _cascade(self, job: Job, stage: StageName, *, first: bool) -> None:
        """``stage`` produced new or different results: its dependents run (forced) in this job.

        ``first``: the stage had no results before (e.g. separation ran for the first time, so
        melody, lyrics and notes can run now, and chords can use the stems).  Dependents the job
        already includes become forced, so results kept from an earlier run are recomputed; any
        that are not already waiting are shown as queued with the reason.
        """
        deps = [d for d in DEPENDENTS[stage] if d not in job.finished]
        if not deps:
            return
        added = {d for d in deps if d not in job.stages}
        with self._cv:
            job.stages |= set(deps)
            job.forced |= set(deps)
            for d in deps:
                job.stale_after.setdefault(d, stage)
            self._persist_queue_locked()
        message = _cascade_message(stage, first)

        def mark(s: Song) -> None:
            for name in deps:
                state = s.stages[name]
                if state.status == "pending" and name not in added:
                    continue  # already queued in this job (e.g. the first run of the pipeline)
                if state.status != "pending":
                    job.previous.setdefault(name, state.model_copy())
                s.stages[name] = StageState(status="pending", message=message)

        self.library.update(job.song_id, mark, notify=self._notify_song)
        log.info("%s: %s %s results, so %s will use them", job.song_id, "first" if first else "new", stage,
                 ", ".join(deps))

    def _run_stage(self, job: Job, stage: StageName) -> bool:
        """Run one stage; returns True when it changed files the score depends on."""
        song_id = job.song_id
        song = self.library.get(song_id)
        paths = self.library.paths(song_id)
        forced = stage in job.forced
        if stage == "ingest":
            return self._run_ingest(job, paths, song, forced)
        if stage == "score":
            self._rebuild_score(song_id, reason=None)
            return False
        plan = self.registry.plan(stage, paths, song)
        if plan.skip_reason:
            self._skip_stage(song_id, stage, plan.skip_reason)
            return False
        steps = plan.steps_to_run(forced)
        if not steps:
            if stage == "separate":
                self._ensure_stem_peaks(song_id, paths)
            self._mark_up_to_date(job, song, stage, plan)
            return False

        self._start_stage(song_id, stage)
        t0 = time.monotonic()
        errors: list[str] = []
        models: list[str | None] = []
        done_labels: list[str] = []
        committed = False
        n = len(steps)
        try:
            for i, step in enumerate(steps):
                job.token.check()
                prefix = f"{step.label}: " if n > 1 else ""

                def report(p: float, message: str | None, i: int = i, prefix: str = prefix) -> None:
                    self._progress(song_id, stage, (i + p) / n, prefix + message if message else None)

                self._progress(song_id, stage, i / n, f"{prefix}starting {step.tool} {step.command}")
                try:
                    infos = self._run_step(job, paths, song, step, report)
                except StepError as exc:
                    errors.append(f"{step.label}: {exc}" if n > 1 else str(exc))
                    continue
                committed = True
                done_labels.append(step.label)
                models.extend(info.model for info in infos)
        except Cancelled:
            self._cancel_stage(job, song_id, stage, paths)
            return committed
        model = _join_unique(models)
        if errors:
            summary = f"{len(done_labels)} of {n} steps finished" if done_labels else "Failed"
            self._fail_stage(song_id, stage, "; ".join(errors), message=summary, model=model)
        else:
            what = f"{', '.join(done_labels)} · " if n > 1 else ""
            # Every output now exists: name the models behind all of them, also those of steps
            # that were up to date and did not run this time.
            model = self._models_of(plan) or model
            self._finish_stage(song_id, stage, f"{what}done in {_fmt_seconds(time.monotonic() - t0)}", model=model)
        return committed

    # ------------------------------------------------------------------ tool steps

    def _run_step(self, job: Job, paths: SongPaths, song: Song, step: Step,
                  report: Callable[[float, str | None], None]) -> list[ToolInfo]:
        missing = [p.name for p in step.requires if not p.is_file()]
        if missing:
            raise StepError(f"needs {', '.join(missing)}, which is missing")
        try:
            paths.work_dir.mkdir(exist_ok=True)
        except FileNotFoundError as exc:
            raise SongNotFound(song.id) from exc
        staging = paths.work_dir / f"{step.stage}-{step.label}-{secrets.token_hex(3)}"
        staging.mkdir()
        try:
            cmd = self.registry.command(step.tool, step.command, staging, step.make_args(), locked=step.locked)
            reported = self._exec_tool(job, paths, step, cmd, report)
            report(1.0, "saving results")
            if step.separation:
                return [self._commit_separation(job, paths, song, step, staging)]
            return self._commit_outputs(step, staging, reported)
        finally:
            rmtree(staging)
            try:
                paths.work_dir.rmdir()  # only succeeds when empty
            except OSError:
                pass

    def _exec_tool(self, job: Job, paths: SongPaths, step: Step, cmd: list[str],
                   report: Callable[[float, str | None], None]) -> list[str]:
        try:
            paths.logs_dir.mkdir(exist_ok=True)
            logf = open(paths.log(step.stage), "ab", buffering=0)  # noqa: SIM115 - closed below
        except FileNotFoundError as exc:
            raise SongNotFound(paths.root.name) from exc
        run = _Run()
        log_lock = threading.Lock()

        def write_raw(data: bytes) -> None:
            # Helper threads that outlive their join timeout (a grandchild holding stderr open)
            # may still write after the log is closed: drop those bytes instead of raising.
            with log_lock:
                if not logf.closed:
                    try:
                        logf.write(data)
                    except OSError:
                        pass

        def write_log(text: str) -> None:
            write_raw(text.encode("utf-8", "replace"))

        try:
            write_log(f"\n==== {utcnow_iso()} {step.tool} {step.command} ({step.label}) ====\n$ {shlex.join(cmd)}\n")
            t0 = time.monotonic()
            try:
                proc = subprocess.Popen(
                    cmd,
                    cwd=self.registry.cwd(step.tool),
                    env=self.settings.tool_env(),
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    start_new_session=True,
                )
            except OSError as exc:
                write_log(f"could not start: {exc}\n")
                raise StepError(f"could not start the {step.tool} tool: {exc}") from exc
            job.token.register(proc)
            stop_watch = threading.Event()

            def pump_stderr() -> None:
                assert proc.stderr is not None
                for chunk in iter(lambda: proc.stderr.read1(65536), b""):  # type: ignore[union-attr]
                    run.stderr_tail.append(chunk)
                    write_raw(chunk)

            def watchdog() -> None:
                exited_at: float | None = None
                while not stop_watch.wait(0.25):
                    now = time.monotonic()
                    if proc.poll() is not None:
                        # The tool is gone; if its output pipe stays open, something it started
                        # still holds it.  Sweep the process group so the reader can finish.
                        exited_at = exited_at or now
                        if now - exited_at > 10.0:
                            write_log("[overtone] the tool exited but left processes behind; stopping them\n")
                            try:
                                os.killpg(proc.pid, signal.SIGKILL)
                            except (ProcessLookupError, PermissionError):
                                pass
                            return
                        continue
                    if run.first_output_at is None:
                        if now - t0 > self.settings.startup_timeout_s:
                            run.timed_out = (f"no output from the {step.tool} tool within "
                                             f"{self.settings.startup_timeout_s:.0f} s")
                        elif not run.waiting_noted and now - t0 > WAITING_NOTICE_S:
                            # Silent so far: usually queued behind another model on the
                            # machine-wide ML lock, or syncing its environment.  Say so.
                            run.waiting_noted = True
                            try:
                                report(0.0, WAITING_MESSAGE if step.locked else STARTING_MESSAGE)
                            except Exception:  # noqa: BLE001 - e.g. the song was deleted; keep watching
                                pass
                    elif run.result_at is not None and now - run.result_at > self.settings.result_exit_grace_s:
                        run.forced_exit = True
                        write_log(f"[overtone] the tool reported its result but was still running "
                                  f"{self.settings.result_exit_grace_s:.0f} s later; stopping it\n")
                        kill_process_group(proc, self.settings.kill_grace_s)
                        return
                    elif now - run.first_output_at > step.timeout_s:
                        run.timed_out = f"timed out after {_fmt_seconds(step.timeout_s)}"
                    if run.timed_out:
                        write_log(f"[overtone] {run.timed_out}; stopping the tool\n")
                        kill_process_group(proc, self.settings.kill_grace_s)
                        return

            threads = [threading.Thread(target=pump_stderr, daemon=True), threading.Thread(target=watchdog, daemon=True)]
            for t in threads:
                t.start()
            try:
                assert proc.stdout is not None
                for raw in proc.stdout:
                    if run.first_output_at is None:
                        run.first_output_at = time.monotonic()
                    self._handle_line(raw, run, report, write_log)
                rc = proc.wait()
            finally:
                stop_watch.set()
                if proc.poll() is None:  # we are leaving because of an exception: do not leak the tool
                    kill_process_group(proc, self.settings.kill_grace_s)
                job.token.unregister(proc)
                for t in threads:
                    t.join(timeout=5)
                # Close the pipes now rather than at garbage collection; skip one whose reader
                # is still stuck (a grandchild holding it open), closing it under the reader is unsafe.
                for pipe, reader in ((proc.stdout, None), (proc.stderr, threads[0])):
                    if pipe is not None and (reader is None or not reader.is_alive()):
                        try:
                            pipe.close()
                        except OSError:
                            pass
            write_log(f"==== exit {rc} after {_fmt_seconds(time.monotonic() - t0)} ====\n")
        finally:
            with log_lock:
                logf.close()

        job.token.check()
        if run.timed_out:
            raise StepError(run.timed_out)
        if run.forced_exit and run.result_files is not None and not run.error:
            return run.result_files  # its results are complete; only its exit hung
        if rc != 0:
            raise StepError(_describe_exit(rc, run.error or self._stderr_summary(run)))
        if run.error:
            raise StepError(run.error)
        if run.result_files is None:
            raise StepError("the tool finished without reporting a result")
        return run.result_files

    @staticmethod
    def _handle_line(raw: bytes, run: _Run, report: Callable[[float, str | None], None],
                     write_log: Callable[[str], None]) -> None:
        line = raw.decode("utf-8", "replace").strip()
        if not line:
            return
        try:
            event = json.loads(line)
            if not isinstance(event, dict):
                raise ValueError("not an object")
        except ValueError:
            write_log(f"[stdout] {line}\n")  # contract violation, but harmless: keep it for debugging
            return
        kind = event.get("event")
        if kind == "progress":
            try:
                p = float(event.get("progress", 0.0))
            except (TypeError, ValueError):
                p = 0.0
            p = min(max(p, 0.0), 1.0) if p == p else 0.0
            message = event.get("message")
            report(p, str(message)[:200] if message is not None else None)
        elif kind == "log":
            write_log(f"[{event.get('level', 'info')}] {event.get('message', '')}\n")
        elif kind == "result":
            files = event.get("files")
            run.result_files = [str(f) for f in files] if isinstance(files, list) else []
            run.result_at = time.monotonic()
        elif kind == "error":
            run.error = str(event.get("message") or "the tool reported an error")[:2000]
            write_log(f"[error] {run.error}\n")
        else:
            write_log(f"[stdout] {line}\n")

    @staticmethod
    def _stderr_summary(run: _Run) -> str | None:
        """Last meaningful stderr line (e.g. the exception line of a traceback)."""
        text = b"".join(run.stderr_tail).decode("utf-8", "replace")
        for line in reversed(text.replace("\r", "\n").splitlines()):
            line = line.strip()
            if line:
                return line[:300]
        return None

    def _commit_outputs(self, step: Step, staging: Path, reported: list[str]) -> list[ToolInfo]:
        validated: list[tuple[Path, Path, BaseModel]] = []
        for out in step.outputs:
            src = staging / out.filename
            if not src.is_file():
                names = sorted({Path(f).name for f in reported})
                hint = f" (it reported: {', '.join(names)})" if names else ""
                raise StepError(f"the tool did not write {out.filename}{hint}")
            try:
                validated.append((src, out.dest, validate_file(src, out.schema)))
            except ToolOutputError as exc:
                raise StepError(str(exc)) from exc
        infos = []
        for src, dest, model in validated:
            dest.parent.mkdir(exist_ok=True)
            os.replace(src, dest)
            infos.append(model.tool)  # type: ignore[attr-defined]
        return infos

    def _commit_separation(self, job: Job, paths: SongPaths, song: Song, step: Step, staging: Path) -> ToolInfo:
        """Validate stems, conform them to the mix's exact format and length, and swap them in."""
        try:
            sep = validate_file(staging / "separation.json", SeparationFile)
        except ToolOutputError as exc:
            raise StepError(str(exc)) from exc
        assert isinstance(sep, SeparationFile)
        frames = media.wav_info(paths.audio).frames
        incoming: dict[str, Path] = {}
        notes: list[str] = []
        for name, rel in sep.stems.items():
            if name not in CANONICAL_STEMS:
                notes.append(f"ignored non-canonical stem {name!r}")
                continue
            src = (staging / rel).resolve()
            if staging.resolve() not in src.parents or not src.is_file():
                raise StepError(f"stem {name!r}: {rel} was not written inside the output folder")
            incoming[name] = src
        if not incoming:
            raise StepError("separation.json lists no usable stems")
        conformed: dict[str, Path] = {}
        for name, src in incoming.items():
            job.token.check()
            dst = staging / f".conformed-{name}.wav"
            try:
                fixes = media.conform_wav(src, dst, frames=frames, ffmpeg=self.settings.ffmpeg, token=job.token)
            except (MediaError, RuntimeError, OSError) as exc:
                raise StepError(f"stem {name!r} is not usable audio: {exc}") from exc
            if fixes:
                notes.append(f"{name}: {', '.join(fixes)}")
            conformed[name] = dst
        if notes:
            self._append_log(paths, "separate", "".join(f"[overtone] {n}\n" for n in notes))

        ordered = [s for s in CANONICAL_STEMS if s in conformed]
        paths.stems_dir.mkdir(exist_ok=True)
        for name in CANONICAL_STEMS:
            if name in conformed:
                os.replace(conformed[name], paths.stem(name))
                self.derived.invalidate(paths, name)
            elif paths.stem(name).exists():
                # A different model produced a different stem set: drop what no longer exists.
                paths.stem(name).unlink()
                self.derived.invalidate(paths, name)
                if name in NOTE_PARTS:
                    paths.analysis(f"notes.{name}").unlink(missing_ok=True)
        clean = SeparationFile(tool=sep.tool, stems={n: f"{n}.wav" for n in ordered}, sample_rate=media.SAMPLE_RATE,
                               num_samples=frames)
        atomic_write_json(paths.separation, clean)
        # The new stems are in place: finish the bookkeeping even if a cancel arrives now (peaks
        # take a fraction of a second each), so song.stems and the peaks always match the stems.
        for i, name in enumerate(ordered):
            self._progress(song.id, "separate", 0.999, f"waveform peaks for {name} ({i + 1}/{len(ordered)})")
            self.derived.peaks_path(paths, name, force=True)
        self.library.update(song.id, lambda s: setattr(s, "stems", ordered), notify=self._notify_song)
        return sep.tool

    def _ensure_stem_peaks(self, song_id: str, paths: SongPaths) -> None:
        """Regenerate missing or stale stem peaks (derived media) and resync ``song.stems``."""
        stems = paths.available_stems()
        for name in stems:
            try:
                self.derived.peaks_path(paths, name)
            except (OSError, MediaError, RuntimeError) as exc:  # the API retries lazily on request
                log.warning("Could not compute peaks for %s/%s: %s", song_id, name, exc)
        if self.library.get(song_id).stems != stems:
            self.library.update(song_id, lambda s: setattr(s, "stems", stems), notify=self._notify_song)

    # ------------------------------------------------------------------ core stages

    def _run_ingest(self, job: Job, paths: SongPaths, song: Song, forced: bool) -> bool:
        song_id = song.id
        original = paths.original()
        if original is None:
            self._fail_stage(song_id, "ingest", "The original upload is missing from the song folder")
            return False
        need_convert = forced or not paths.audio.is_file()
        if not need_convert and self._ingest_outputs_exist(paths):
            self._mark_up_to_date(job, song, "ingest", None)
            return False
        self._start_stage(song_id, "ingest")
        t0 = time.monotonic()
        try:
            if need_convert:
                self._progress(song_id, "ingest", 0.0, "Reading the file")
                info = media.probe(original, self.settings.ffprobe)
                job.token.check()
                wav = media.convert_to_wav(
                    original, paths.audio, ffmpeg=self.settings.ffmpeg, duration_hint=info.duration_s,
                    channels=info.channels, token=job.token,
                    progress=lambda p, _m: self._progress(song_id, "ingest", 0.02 + 0.48 * p,
                                                          "Converting to 44.1 kHz stereo WAV"),
                )

                def set_audio(s: Song) -> None:
                    s.duration_s = round(wav.duration_s, 6)
                    s.sample_rate = media.SAMPLE_RATE
                    s.channels = max(1, info.channels)

                self.library.update(song_id, set_audio, notify=self._notify_song)
            self._progress(song_id, "ingest", 0.5, "Computing waveform peaks")
            self.derived.peaks_path(paths, "mix", force=need_convert)
            job.token.check()
            self._progress(song_id, "ingest", 0.55, "Rendering the spectrogram")
            self.derived.spectrogram_meta(
                paths, "mix", force=need_convert, token=job.token,
                progress=lambda p, _m: self._progress(song_id, "ingest", 0.55 + 0.45 * p, "Rendering the spectrogram"),
            )
        except Cancelled:
            self._cancel_stage(job, song_id, "ingest", paths)
            return False
        except (MediaError, OSError, RuntimeError) as exc:
            self._log_exception(paths, "ingest", exc)
            self._fail_stage(song_id, "ingest", str(exc))
            return False
        dur = self.library.get(song_id).duration_s
        self._finish_stage(song_id, "ingest",
                           f"{_fmt_seconds(dur)} of audio · 44.1 kHz stereo · done in {_fmt_seconds(time.monotonic() - t0)}")
        return True

    def _score_lock(self, song_id: str) -> threading.Lock:
        with self._score_guard:
            return self._score_locks.setdefault(song_id, threading.Lock())

    def _rebuild_score(self, song_id: str, reason: str | None) -> Song:
        with self._score_lock(song_id):
            paths = self.library.paths(song_id)
            song = self.library.get(song_id)
            if not paths.audio.is_file():
                return self._skip_stage(song_id, "score", "Needs the converted audio (ingest has not completed)")
            self._start_stage(song_id, "score", message="Building the lead sheet")
            try:
                built = build_score(paths.root, song)
                score = Score.model_validate(built.model_dump() if isinstance(built, BaseModel) else built)
                atomic_write_text(paths.score, score.model_dump_json())
            except Exception as exc:  # a builder bug must not take the pipeline down
                log.exception("Score build failed for %s", song_id)
                self._log_exception(paths, "score", exc)
                has = paths.score.is_file()
                return self._fail_stage(song_id, "score", f"Score builder failed: {exc}",
                                        song_fn=lambda s: setattr(s, "has_score", has))
            warn = f" · {len(score.warnings)} warning{'s' if len(score.warnings) != 1 else ''}" if score.warnings else ""
            message = (f"Updated after {reason}" if reason else "Built from all results") + warn
            return self._finish_stage(song_id, "score", message, song_fn=lambda s: setattr(s, "has_score", True))

    # ------------------------------------------------------------------ outputs

    def _ingest_outputs_exist(self, paths: SongPaths) -> bool:
        if not paths.audio.is_file() or not paths.peaks("mix").is_file():
            return False
        if paths.peaks("mix").stat().st_mtime_ns < paths.audio.stat().st_mtime_ns:
            return False
        return media.read_spectrogram_meta(paths.spectrogram("mix"), paths.audio, self.derived.params) is not None

    def _outputs_exist(self, stage: StageName, paths: SongPaths, song: Song) -> bool:
        if stage == "ingest":
            return self._ingest_outputs_exist(paths)
        if stage == "score":
            return paths.score.is_file()
        plan = self.registry.plan(stage, paths, song)
        return bool(plan.steps) and all(s.is_done() for s in plan.steps)

    @staticmethod
    def _models_of(plan: StagePlan | None) -> str | None:
        if plan is None:
            return None
        models: list[str | None] = []
        for path in plan.outputs:
            try:
                tool = json.loads(path.read_bytes()).get("tool") or {}
                models.append(str(tool.get("model") or "") or None)
            except (OSError, ValueError, AttributeError):
                continue
        return _join_unique(models)

    # ------------------------------------------------------------------ stage state

    def _notify_song(self, song: Song) -> None:
        self.hub.publish(SongEvent(song=song))

    def _update_stage(self, song_id: str, stage: StageName, *, persist: bool = True, event: str = "song",
                      song_fn: Callable[[Song], None] | None = None, **changes: object) -> Song:
        def fn(s: Song) -> None:
            s.stages[stage] = s.stages[stage].model_copy(update=changes)
            if song_fn is not None:
                song_fn(s)

        def notify(s: Song) -> None:
            if event == "song":
                self.hub.publish(SongEvent(song=s))
            elif event == "stage":
                self.hub.publish(StageEvent(song_id=s.id, stage=stage, state=s.stages[stage]))

        return self.library.update(song_id, fn, persist=persist, notify=notify)

    def _start_stage(self, song_id: str, stage: StageName, message: str = "Starting") -> Song:
        self._emit_at.pop((song_id, stage), None)
        return self._update_stage(song_id, stage, status="running", progress=0.0, message=message,
                                  started_at=utcnow_iso(), finished_at=None, error=None, model=None)

    def _progress(self, song_id: str, stage: StageName, p: float, message: str | None) -> None:
        now = time.monotonic()
        key = (song_id, stage)
        persist = now - self._persist_at.get(key, 0.0) >= 5.0
        publish = now - self._emit_at.get(key, 0.0) >= 0.15
        if persist:
            self._persist_at[key] = now
        if publish:
            self._emit_at[key] = now
        changes: dict[str, object] = {"progress": round(min(max(p, 0.0), 0.999), 4)}
        if message:
            changes["message"] = message
        self._update_stage(song_id, stage, persist=persist, event="stage" if publish else "none", **changes)

    def _finish_stage(self, song_id: str, stage: StageName, message: str, *, model: str | None = None,
                      song_fn: Callable[[Song], None] | None = None) -> Song:
        return self._update_stage(song_id, stage, song_fn=song_fn, status="done", progress=1.0, message=message,
                                  finished_at=utcnow_iso(), error=None, model=model)

    def _fail_stage(self, song_id: str, stage: StageName, error: str, *, message: str = "Failed",
                    model: str | None = None, song_fn: Callable[[Song], None] | None = None) -> Song:
        return self._update_stage(song_id, stage, song_fn=song_fn, status="error", message=message,
                                  error=error[:4000], finished_at=utcnow_iso(), model=model)

    def _skip_stage(self, song_id: str, stage: StageName, reason: str) -> Song:
        return self._update_stage(song_id, stage, status="skipped", progress=0.0, message=reason, error=None,
                                  started_at=None, finished_at=utcnow_iso(), model=None)

    def _mark_up_to_date(self, job: Job, song: Song, stage: StageName, plan: StagePlan | None) -> None:
        previous = job.previous.get(stage) or song.stages[stage]
        if previous.status == "done":
            self._update_stage(song.id, stage, **previous.model_dump())
        else:
            self._finish_stage(song.id, stage, UP_TO_DATE, model=previous.model or self._models_of(plan))

    def _cancel_stage(self, job: Job, song_id: str, stage: StageName, paths: SongPaths) -> None:
        if job.token.reason == SHUTDOWN:
            self._update_stage(song_id, stage, status="pending", progress=0.0, message=RESUME_MESSAGE,
                               started_at=None, finished_at=None, error=None)
            return
        song = self.library.get(song_id)
        if self._outputs_exist(stage, paths, song):
            previous = job.previous.get(stage)
            kept = _stale_message(job.stale_after[stage]) if stage in job.stale_after else KEPT_PREVIOUS
            if previous is not None and previous.status == "done":
                self._update_stage(song_id, stage, **{**previous.model_dump(), "message": kept})
            else:
                self._finish_stage(song_id, stage, kept)
        else:
            self._fail_stage(song_id, stage, "Cancelled", message="Cancelled")

    def _settle_unstarted(self, job: Job, stages: Iterable[StageName]) -> None:
        """After a cancel: stages that never started get their old record back (or 'Cancelled')."""
        try:
            paths = self.library.paths(job.song_id)
            song = self.library.get(job.song_id)
        except SongNotFound:
            return
        names = [n for n in stages if song.stages[n].status == "pending"]
        if not names:
            return
        restore = {n: self._outputs_exist(n, paths, song) for n in names}

        def fn(s: Song) -> None:
            for name in names:
                if s.stages[name].status != "pending":
                    continue
                previous = job.previous.get(name)
                if restore[name]:
                    if previous is not None and previous.status == "done":
                        s.stages[name] = previous.model_copy()
                        if name in job.stale_after:  # old results kept, but they describe older inputs
                            s.stages[name].message = _stale_message(job.stale_after[name])
                    else:
                        s.stages[name] = StageState(status="done", progress=1.0, message=KEPT_PREVIOUS,
                                                    finished_at=utcnow_iso())
                elif previous is not None and previous.status in ("error", "skipped"):
                    s.stages[name] = previous.model_copy()
                else:
                    s.stages[name] = StageState(status="pending", message="Cancelled")

        try:
            self.library.update(job.song_id, fn, notify=self._notify_song)
        except SongNotFound:
            pass

    def _refresh_status(self, song_id: str) -> Song | None:
        with self._cv:
            activity = self._activity_locked(song_id)
            try:
                return self.library.update(
                    song_id, lambda s: setattr(s, "status", self._derive_status(s, activity)), notify=self._notify_song
                )
            except SongNotFound:
                return None

    # ------------------------------------------------------------------ logs

    def _append_log(self, paths: SongPaths, stage: str, text: str) -> None:
        try:
            paths.logs_dir.mkdir(exist_ok=True)
            with open(paths.log(stage), "a", encoding="utf-8") as fh:
                fh.write(text)
        except OSError:
            pass

    def _log_exception(self, paths: SongPaths, stage: str, exc: BaseException) -> None:
        tb = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
        self._append_log(paths, stage, f"\n==== {utcnow_iso()} {stage} failed ====\n{tb}")
