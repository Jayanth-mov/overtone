"""Accuracy on the synthetic fixtures' ground-truth stems (mir_eval transcription metrics).

These run the real models (Transkun for piano: ~15 s on the Apple GPU for both fixtures), so
they are marked slow.  Run them under the machine-wide ML lock:

    scripts/mlrun uv run --project backend/tools/notes pytest backend/tools/notes/tests -m slow
"""

from __future__ import annotations

import json

import pytest
from conftest import FIXTURES

from overtone_notes.audio import load_audio
from overtone_notes.evaluate import score
from overtone_notes.transcribe import transcribe_audio

# (fixture, part): minimum onset-only F1, minimum F1 with offsets.  Measured values are in
# the README; the floors leave a margin for numerical differences between devices.
FLOORS = {
    ("synth_pop", "piano"): (0.97, 0.85),
    ("synth_waltz", "piano"): (0.97, 0.93),
    ("synth_pop", "bass"): (0.95, 0.90),
    ("synth_waltz", "bass"): (0.95, 0.90),
    ("synth_pop", "guitar"): (0.80, 0.60),
}


@pytest.mark.slow
@pytest.mark.parametrize("fixture,part", sorted(FLOORS))
def test_fixture_accuracy(fixture, part):
    truth = json.loads((FIXTURES / fixture / "truth.json").read_text())
    audio = load_audio(FIXTURES / fixture / "stems" / f"{part}.flac")
    outcome = transcribe_audio(audio, part)
    metrics = score(truth["parts"][part], [(n.start, n.end, n.midi) for n in outcome.notes])
    onset_floor, offset_floor = FLOORS[(fixture, part)]
    assert metrics["onset_f"] >= onset_floor, metrics
    assert metrics["offset_f"] >= offset_floor, metrics
    if part == "bass":
        notes = outcome.notes
        assert all(a.end <= b.start + 1e-9 for a, b in zip(notes, notes[1:])), "bass must be monophonic"
    if part != "piano":
        assert outcome.pedal == []
