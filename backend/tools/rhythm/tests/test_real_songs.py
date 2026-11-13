"""Opt-in end-to-end check on a real song (full length, so it is not part of the default run).

    OVERTONE_RHYTHM_REAL=1 scripts/mlrun uv run --project backend/tools/rhythm \
        pytest backend/tools/rhythm/tests/test_real_songs.py -s

Needs ``scripts/fetch-test-songs.sh`` (data/test-songs/) and the Beat This! checkpoint.
"Is It Right?" (Lower Loveday, CC BY-SA 3.0) has reference lyric line timings; its chorus
opens with "I've been thinking about you lately" four times.
"""

from __future__ import annotations

import json
import os
from collections import Counter

import numpy as np
import pytest
from conftest import TEST_SONGS, requires_model, run_cli

SONG = TEST_SONGS / "is_it_right.mp3"
pytestmark = [
    pytest.mark.skipif(os.environ.get("OVERTONE_RHYTHM_REAL") != "1", reason="set OVERTONE_RHYTHM_REAL=1"),
    pytest.mark.skipif(not SONG.is_file(), reason="run scripts/fetch-test-songs.sh first"),
    requires_model,
]


def test_is_it_right(tmp_path) -> None:
    code, _, err = run_cli("beats", "--out", str(tmp_path), "--input", str(SONG))
    assert code == 0, err[-2000:]
    beats = json.loads((tmp_path / "beats.json").read_text())
    b = np.asarray(beats["beats"])
    tempo = 60.0 / np.median(np.diff(b))
    index = {t: i for i, t in enumerate(beats["beats"])}
    bars = Counter(np.diff([index[d] for d in beats["downbeats"]]).tolist())
    print(f"{len(b)} beats, {len(beats['downbeats'])} downbeats, {tempo:.1f} BPM, bars {bars.most_common(3)}, "
          f"{beats['tool']['elapsed_s']} s on {beats['tool']['device']}")
    assert 130 <= tempo <= 140
    assert bars[4] / sum(bars.values()) >= 0.9

    code, _, err = run_cli("sections", "--out", str(tmp_path), "--input", str(SONG), "--beats",
                           str(tmp_path / "beats.json"))
    assert code == 0, err[-2000:]
    sections = json.loads((tmp_path / "sections.json").read_text())["sections"]
    print([(s["label"], s["start"]) for s in sections])
    assert 6 <= len(sections) <= 16

    timings = json.loads((TEST_SONGS / "is_it_right.timings.json").read_text())
    chorus = [line["start"] for line in timings["lines"] if line["text"].startswith("I've been thinking")]
    assert len(chorus) == 4
    bar = 4 * 60.0 / tempo
    labels = []
    for t in chorus:
        # The section starts on the bar line at (or just before) the sung line.
        near = [s for s in sections if t - 1.6 * bar <= s["start"] <= t + 0.5]
        assert near, f"no section starts near the chorus at {t:.1f} s"
        labels.append(near[0]["label"])
    assert len(set(labels)) == 1, labels
