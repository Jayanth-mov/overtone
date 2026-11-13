"""End-to-end runs of the real models on the synthetic fixtures (needs `setup`; ~1 minute).

Run with: scripts/mlrun uv run --project backend/tools/harmony pytest -m slow
"""

from __future__ import annotations

import json

import numpy as np
import pytest

from conftest import FIXTURES, contract_models, run_tool, weights_present

pytestmark = [
    pytest.mark.slow,
    pytest.mark.skipif(not weights_present(), reason="model weights not installed (run setup)"),
]


def _truth(name: str) -> dict:
    return json.loads((FIXTURES / name / "truth.json").read_text())


def _mir_scores(truth: dict, chords: list[dict]) -> dict:
    mir_eval = pytest.importorskip("mir_eval")
    ref = truth["chords"]
    return mir_eval.chord.evaluate(np.array([[c["start"], c["end"]] for c in ref]), [c["label"] for c in ref],
                                   np.array([[c["start"], c["end"]] for c in chords]), [c["label"] for c in chords])


def _write_beats(path, truth: dict) -> None:
    path.write_text(json.dumps({"tool": {"name": "truth", "version": "1", "model": "truth", "device": "cpu",
                                         "elapsed_s": 0.0},
                                "beats": truth["beats"], "downbeats": truth["downbeats"]}))


@pytest.mark.parametrize("model, majmin_min, sevenths_min", [("ismir2019", 0.95, 0.95), ("btc", 0.93, 0.88)])
def test_chords_on_waltz_fixture_with_beats(workdir, model, majmin_min, sevenths_min):
    truth = _truth("synth_waltz")
    beats = workdir / "beats.json"
    _write_beats(beats, truth)
    out = workdir / "out"
    code, events, stderr = run_tool("chords", "--out", str(out), "--input", str(FIXTURES / "synth_waltz" / "mix.flac"),
                                    "--beats", str(beats), "--model", model)
    assert code == 0, stderr
    assert events[-1]["event"] == "result"
    data = json.loads((out / "chords.json").read_text())
    contract_models().ChordsFile.model_validate(data)
    chords = data["chords"]
    # contiguous cover of the file, repeats merged, changes only on beats
    assert chords[0]["start"] == 0.0 and chords[-1]["end"] == pytest.approx(truth["duration_s"], abs=1e-3)
    assert all(a["end"] == b["start"] for a, b in zip(chords, chords[1:]))
    assert all(a["label"] != b["label"] for a, b in zip(chords, chords[1:]))
    beat_times = np.array(truth["beats"])
    for c in chords[1:]:
        assert np.min(np.abs(beat_times - c["start"])) < 2e-3 or c["start"] > beat_times[-1]
    assert all(0.0 <= c["confidence"] <= 1.0 for c in chords)
    scores = _mir_scores(truth, chords)
    assert scores["majmin"] >= majmin_min
    assert scores["sevenths"] >= sevenths_min


def test_chords_on_pop_fixture_without_beats(workdir):
    truth = _truth("synth_pop")
    out = workdir / "out"
    code, _, stderr = run_tool("chords", "--out", str(out), "--input", str(FIXTURES / "synth_pop" / "mix.flac"))
    assert code == 0, stderr
    chords = json.loads((out / "chords.json").read_text())["chords"]
    scores = _mir_scores(truth, chords)
    assert scores["majmin"] >= 0.95
    assert scores["sevenths"] >= 0.95
    # no flicker: nothing shorter than a quarter second
    assert min(c["end"] - c["start"] for c in chords) >= 0.25


@pytest.mark.parametrize("name", ["synth_pop", "synth_waltz"])
def test_key_on_fixtures_audio_only_and_with_detected_chords(workdir, name):
    truth = _truth(name)
    mix = str(FIXTURES / name / "mix.flac")
    code, _, stderr = run_tool("key", "--out", str(workdir / "a"), "--input", mix)
    assert code == 0, stderr
    audio_only = json.loads((workdir / "a" / "key.json").read_text())
    code, _, stderr = run_tool("chords", "--out", str(workdir / "c"), "--input", mix)
    assert code == 0, stderr
    code, _, stderr = run_tool("key", "--out", str(workdir / "k"), "--input", mix,
                               "--chords", str(workdir / "c" / "chords.json"))
    assert code == 0, stderr
    with_chords = json.loads((workdir / "k" / "key.json").read_text())
    expected = (truth["key"]["tonic"], truth["key"]["mode"])
    for result in (audio_only, with_chords):
        contract_models().KeyFile.model_validate(result)
        assert (result["tonic"], result["mode"]) == expected
        assert result["confidence"] >= 0.6


def test_stems_source_uses_harmonic_stems(workdir, write_wav):
    """--source stems sums bass/guitar/piano/other WAV stems (here: the fixture's, converted)."""
    import soundfile as sf

    truth = _truth("synth_waltz")
    stems = workdir / "stems"
    stems.mkdir()
    for name in truth["stems"]:
        y, sr = sf.read(str(FIXTURES / "synth_waltz" / "stems" / f"{name}.flac"), always_2d=True)
        write_wav(stems / f"{name}.wav", y, sr)
    out = workdir / "out"
    code, events, stderr = run_tool("chords", "--out", str(out), "--input", str(FIXTURES / "synth_waltz" / "mix.flac"),
                                    "--stems-dir", str(stems), "--source", "stems")
    assert code == 0, stderr
    logs = " ".join(e.get("message", "") for e in events if e["event"] == "log")
    assert "bass+piano stems" in logs
    chords = json.loads((out / "chords.json").read_text())["chords"]
    assert _mir_scores(truth, chords)["majmin"] >= 0.95


@pytest.mark.parametrize("seconds, silent", [(0.3, False), (3.0, True)])
def test_short_and_silent_inputs_give_valid_files(workdir, write_wav, seconds, silent):
    from conftest import synth_chords

    if silent:
        data = np.zeros((int(44100 * seconds), 2))
    else:
        data = synth_chords([([60, 64, 67], seconds)])
    wav = write_wav(workdir / "audio.wav", data)
    for model in ("ismir2019", "btc"):
        out = workdir / model
        code, _, stderr = run_tool("chords", "--out", str(out), "--input", str(wav), "--model", model)
        assert code == 0, stderr
        data = json.loads((out / "chords.json").read_text())
        contract_models().ChordsFile.model_validate(data)
        assert data["chords"][0]["start"] == 0.0
        assert data["chords"][-1]["end"] == pytest.approx(seconds, abs=1e-3)
        if silent:
            assert [c["label"] for c in data["chords"]] == ["N"]
    code, _, stderr = run_tool("key", "--out", str(workdir / "k"), "--input", str(wav))
    assert code == 0, stderr
    contract_models().KeyFile.model_validate(json.loads((workdir / "k" / "key.json").read_text()))
