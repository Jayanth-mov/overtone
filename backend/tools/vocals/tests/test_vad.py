"""Vocal activity regions from the stem's energy, chunk packing and rendering."""

from __future__ import annotations

import numpy as np
import pytest

from overtone_vocals import vad
from overtone_vocals.audio import frame_rms_db

SR = 16000


def tone(seconds: float, level_db: float, hz: float = 220.0) -> np.ndarray:
    t = np.arange(int(seconds * SR)) / SR
    return (10 ** (level_db / 20) * np.sqrt(2) * np.sin(2 * np.pi * hz * t)).astype(np.float32)


def silence(seconds: float, level_db: float | None = None) -> np.ndarray:
    n = int(seconds * SR)
    if level_db is None:
        return np.zeros(n, dtype=np.float32)
    rng = np.random.default_rng(0)
    return (10 ** (level_db / 20) * rng.standard_normal(n)).astype(np.float32)


def test_frame_rms_db_levels():
    x = tone(1.0, -20.0)
    lv = frame_rms_db(x, SR, 0.02, 0.04)
    assert np.median(lv) == pytest.approx(-20.0, abs=0.3)
    assert frame_rms_db(np.zeros(SR, dtype=np.float32), SR, 0.02, 0.04).max() <= -110


def test_regions_find_phrases_and_skip_bleed():
    x = np.concatenate([silence(2.0, -70), tone(3.0, -18), silence(0.5, -70), tone(2.0, -20),
                        silence(6.0, -62), tone(2.5, -19), silence(2.0, -70)])
    act = vad.detect(x, SR)
    spans = vad.regions(act, len(x) / SR)
    # the 0.5 s breath is merged; the 6 s gap of quiet bleed separates two regions
    assert len(spans) == 2
    (s0, e0), (s1, e1) = spans
    assert s0 == pytest.approx(2.0 - 0.3, abs=0.05) and e0 == pytest.approx(7.5 + 0.3, abs=0.05)
    assert s1 == pytest.approx(13.5 - 0.3, abs=0.05) and e1 == pytest.approx(16.0 + 0.3, abs=0.05)
    assert act.coverage(3.0, 3.5) == 1.0
    assert act.coverage(10.0, 11.0) == 0.0


def test_silent_stem_has_no_regions():
    x = silence(5.0)
    act = vad.detect(x, SR)
    assert act.singing_db is None
    assert vad.regions(act, 5.0) == []


def test_pack_respects_window_length():
    spans = [(0.0, 5.0), (8.0, 12.0), (20.0, 27.0), (29.0, 40.0), (41.0, 90.0)]
    chunks = vad.pack(spans, max_len_s=28.0)
    assert [(c.start, c.end) for c in chunks] == [(0.0, 27.0), (29.0, 40.0), (41.0, 90.0)]
    assert chunks[0].spans == spans[:3]


def test_render_chunk_silences_gaps():
    x = np.ones(SR * 10, dtype=np.float32)
    chunk = vad.Chunk(start=1.0, end=6.0, spans=[(1.0, 2.0), (4.0, 6.0)])
    y = vad.render_chunk(x, SR, chunk)
    assert len(y) == 5 * SR
    assert y[int(0.5 * SR)] == 1.0  # inside the first region
    assert y[int(2.0 * SR):int(3.0 * SR)].max() == 0.0  # the gap is silent
    assert y[0] == 0.0 and y[int(0.99 * SR)] < 1.0  # faded edges


def test_stem_with_only_bleed_is_inactive():
    x = np.concatenate([silence(1.0, -75), tone(3.0, -52), silence(1.0, -75)])
    act = vad.detect(x, SR)
    assert act.singing_db is None
    assert vad.regions(act, len(x) / SR) == []
