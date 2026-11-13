"""Note transcription accuracy on the synthetic fixtures' ground-truth vocal stems (mir_eval).

Onset tolerance 50 ms, pitch tolerance 50 cents (fixtures/README.md).  Measured with this
segmenter: synth_pop onset F1 1.00 (0.85 with offsets), synth_waltz 0.98 (0.84).
"""

from __future__ import annotations

import pytest
from conftest import FIXTURES

from overtone_vocals.evaluate import eval_fixture

pytestmark = pytest.mark.slow


@pytest.mark.parametrize("name", ["synth_pop", "synth_waltz"])
def test_fixture_note_f1(name):
    result = eval_fixture(FIXTURES / name)
    ours = result["ours"]
    assert ours["F"] >= 0.9, result  # aim: >= 0.85 onset F1 on the synthetic voice
    assert ours["F_off"] >= 0.7, result
    assert abs(result["est_notes"] - result["ref_notes"]) <= 3, result
    # SwiftF0 runs well over 20x real time on the CPU, the segmenter in well under a second
    assert result["f0_s"] < result["audio_s"] / 20
    assert result["segment_s"] < 1.0
