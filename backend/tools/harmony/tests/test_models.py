from __future__ import annotations

import pytest

from overtone_harmony import models


@pytest.mark.parametrize("n", [1, 100, models.ISMIR_MAX_FRAMES, models.ISMIR_MAX_FRAMES + 1, 3 * models.ISMIR_MAX_FRAMES + 17])
def test_long_inputs_are_split_into_overlapping_chunks_that_partition_the_frames(n):
    chunks = models._ismir_chunks(n)
    kept = []
    for run_start, run_end, keep_start, keep_end in chunks:
        assert 0 <= run_start <= keep_start < keep_end <= run_end <= n
        assert run_end - run_start <= models.ISMIR_MAX_FRAMES
        # every kept frame has context on both sides unless it is near the file edge
        assert keep_start - run_start >= min(keep_start, models.ISMIR_CHUNK_OVERLAP)
        assert run_end - keep_end >= min(n - keep_end, models.ISMIR_CHUNK_OVERLAP)
        kept.extend(range(keep_start, keep_end))
    assert kept == list(range(n))
    if n <= models.ISMIR_MAX_FRAMES:
        assert chunks == [(0, n, 0, n)]
