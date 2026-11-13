"""JSON Lines protocol (spec §3.2): the stdout claim, throttled monotonic progress, and
messages that UTF-8 cannot encode."""

from __future__ import annotations

import io
import json
import math
import os
import subprocess
import sys

from conftest import TOOL_DIR
from overtone_separate.protocol import Emitter, ProgressRange, open_event_stream


def _events(stream: io.StringIO) -> list[dict]:
    return [json.loads(line) for line in stream.getvalue().splitlines()]


def test_library_output_cannot_reach_the_event_stream() -> None:
    """print() and raw writes to fd 1 after claim_stdout land on stderr, events on stdout."""
    code = ("import os\n"
            "from overtone_separate.protocol import Emitter, claim_stdout\n"
            "s = claim_stdout()\n"
            "print('python noise')\n"
            "os.write(1, b'native noise\\n')\n"
            "Emitter(s).log('hello')\n")
    proc = subprocess.run([sys.executable, "-c", code], cwd=TOOL_DIR, capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout == '{"event":"log","level":"info","message":"hello"}\n'
    assert "python noise" in proc.stderr and "native noise" in proc.stderr


def test_progress_is_monotonic_clamped_and_finite() -> None:
    stream = io.StringIO()
    em = Emitter(stream, min_interval_s=0.0)
    em.progress(0.5, "a")
    em.progress(0.25, "b")  # never backwards
    em.progress(math.nan, "c")
    em.progress(7.0, "d")
    values = [e["progress"] for e in _events(stream)]
    assert values == [0.5, 0.5, 0.5, 1.0]
    assert em.last_progress == 1.0


def test_throttled_progress_is_flushed_before_the_result() -> None:
    stream = io.StringIO()
    em = Emitter(stream, min_interval_s=3600.0)
    em.progress(0.1, "first")  # emitted
    em.progress(0.2, "throttled")  # pending
    assert [e["message"] for e in _events(stream)] == ["first"]
    em.result(["/x/separation.json"])
    events = _events(stream)
    assert [e["event"] for e in events] == ["progress", "progress", "result"]
    assert events[1] == {"event": "progress", "progress": 0.2, "message": "throttled"}


def test_progress_range_maps_into_the_parent_bar() -> None:
    stream = io.StringIO()
    em = Emitter(stream, min_interval_s=0.0)
    bar = ProgressRange(em, 0.2, 0.6).sub(0.5, 1.0)
    bar(0.5, "half")
    assert _events(stream)[-1]["progress"] == 0.5  # 0.2 + 0.4 * (0.5 + 0.5 * 0.5)


def test_unencodable_text_cannot_lose_an_event() -> None:
    """A lone surrogate (a mis-decoded byte) in a message is escaped, not a UnicodeEncodeError."""
    r, w = os.pipe()
    stream = open_event_stream(w)
    em = Emitter(stream)
    em.error("cannot read caf\udce9.wav")
    stream.close()
    with os.fdopen(r, "rb") as f:
        line = f.read().decode("utf-8")
    event = json.loads(line)
    assert event["event"] == "error" and event["message"] == "cannot read caf\udce9.wav"
