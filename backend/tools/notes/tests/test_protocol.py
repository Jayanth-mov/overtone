"""JSON Lines emitter."""

from __future__ import annotations

import io
import json

from overtone_notes.protocol import Emitter, ProgressRange


def events(buf: io.StringIO) -> list[dict]:
    return [json.loads(line) for line in buf.getvalue().splitlines()]


def test_progress_is_clamped_monotonic_and_throttled():
    buf = io.StringIO()
    em = Emitter(buf, min_interval_s=3600, echo_stderr=False)
    em.progress(0.5, "half", force=True)
    em.progress(0.2, "backwards", force=True)  # never goes back
    em.progress(float("nan"), "nan", force=True)
    em.progress(0.9, "throttled")  # within the interval: held back
    em.progress(1.7, "over")  # clamped to 1.0, and completion is never throttled
    got = [e["progress"] for e in events(buf)]
    assert got == [0.5, 0.5, 0.5, 1.0]


def test_pending_progress_is_flushed_before_the_result():
    buf = io.StringIO()
    em = Emitter(buf, min_interval_s=3600, echo_stderr=False)
    em.progress(0.1, "a", force=True)
    em.progress(0.6, "b")
    em.result(["/x/notes.bass.json"])
    ev = events(buf)
    assert ev[-2] == {"event": "progress", "progress": 0.6, "message": "b"}
    assert ev[-1] == {"event": "result", "files": ["/x/notes.bass.json"]}


def test_log_levels_and_errors():
    buf = io.StringIO()
    em = Emitter(buf, echo_stderr=False)
    em.log("hello", "verbose")  # unknown level -> info
    em.error("boom")
    assert events(buf) == [{"event": "log", "level": "info", "message": "hello"},
                           {"event": "error", "message": "boom"}]


def test_progress_range_maps_subtasks():
    buf = io.StringIO()
    em = Emitter(buf, min_interval_s=0, echo_stderr=False)
    rng = ProgressRange(em, 0.2, 0.6).sub(0.5, 1.0)
    rng(0.5, "x", force=True)
    assert events(buf)[-1]["progress"] == 0.5
