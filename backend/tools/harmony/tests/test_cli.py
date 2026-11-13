"""The command-line contract (spec §3.2): JSON Lines on stdout, result/error events, exit codes."""

from __future__ import annotations

import json

from conftest import contract_models, run_tool, synth_chords


def _check_protocol(events: list[dict]) -> None:
    assert events, "no events on stdout"
    for e in events:
        assert e["event"] in ("progress", "log", "result", "error")
        if e["event"] == "progress":
            assert 0.0 <= e["progress"] <= 1.0
    progress = [e["progress"] for e in events if e["event"] == "progress"]
    assert progress == sorted(progress), "progress must not go backwards"


def test_key_command_end_to_end(workdir, write_wav):
    prog = [([60, 64, 67], 1.0), ([65, 69, 72], 1.0), ([67, 71, 74], 1.0), ([60, 64, 67], 2.0)] * 2
    wav = write_wav(workdir / "audio.wav", synth_chords(prog))
    chords = workdir / "chords.json"
    chords.write_text(json.dumps({"tool": {"name": "x", "version": "0", "model": "m", "device": "cpu", "elapsed_s": 0},
                                  "chords": [{"start": 0, "end": 3, "label": "C:maj", "confidence": 1.0},
                                             {"start": 3, "end": 4, "label": "G:7", "confidence": 1.0},
                                             {"start": 4, "end": 10, "label": "C:maj", "confidence": 1.0}]}))
    out = workdir / "out"
    code, events, stderr = run_tool("key", "--out", str(out), "--input", str(wav), "--chords", str(chords))
    assert code == 0, stderr
    _check_protocol(events)
    assert events[-1] == {"event": "result", "files": [str(out / "key.json")]}
    data = json.loads((out / "key.json").read_text())
    assert (data["tonic"], data["mode"]) == ("C", "major")
    assert data["tool"]["name"] == "harmony" and data["tool"]["elapsed_s"] >= 0
    schema = contract_models()
    schema.KeyFile.model_validate(data)


def test_missing_input_is_an_error_event(workdir):
    code, events, _ = run_tool("key", "--out", str(workdir), "--input", str(workdir / "nope.wav"))
    assert code == 1
    assert events[-1]["event"] == "error" and "not found" in events[-1]["message"]
    assert not (workdir / "key.json").exists()


def test_bad_arguments_are_an_error_event(workdir):
    code, events, stderr = run_tool("chords", "--out", str(workdir))  # --input missing
    assert code == 2
    assert events[-1]["event"] == "error"
    assert "--input" in stderr


def test_chords_without_weights_tells_how_to_set_up(workdir, write_wav):
    wav = write_wav(workdir / "audio.wav", synth_chords([([60, 64, 67], 1.0)]))
    code, events, _ = run_tool("chords", "--out", str(workdir / "o"), "--input", str(wav),
                               "--models-dir", str(workdir / "empty-models"), "--device", "cpu")
    assert code == 1
    assert events[-1]["event"] == "error" and "setup" in events[-1]["message"]


def test_bad_beats_file_is_reported(workdir, write_wav):
    from conftest import weights_present

    if not weights_present():
        import pytest

        pytest.skip("model weights not installed (run setup)")
    wav = write_wav(workdir / "audio.wav", synth_chords([([60, 64, 67], 1.0)]))
    beats = workdir / "beats.json"
    beats.write_text('{"downbeats": []}')
    code, events, _ = run_tool("chords", "--out", str(workdir / "o"), "--input", str(wav), "--beats", str(beats),
                               "--device", "cpu")
    assert code == 1 and "beats" in events[-1]["message"]


def test_empty_audio_is_an_error_event(workdir, write_wav):
    import numpy as np

    wav = write_wav(workdir / "empty.wav", np.zeros((0, 2)))
    code, events, _ = run_tool("chords", "--out", str(workdir / "o"), "--input", str(wav), "--device", "cpu")
    assert code == 1 and "empty" in events[-1]["message"]


def test_result_lists_absolute_paths_for_a_relative_out_dir(workdir, write_wav):
    """--out relative to the tool's working directory still yields an absolute path in the result."""
    import os
    from pathlib import Path

    from conftest import TOOL_DIR

    wav = write_wav(workdir / "audio.wav", synth_chords([([57, 61, 64], 1.0), ([62, 66, 69], 1.0)]))
    rel_out = os.path.relpath(workdir / "rel-out", TOOL_DIR)  # run_tool runs from TOOL_DIR
    assert not Path(rel_out).is_absolute()
    code, events, stderr = run_tool("key", "--out", rel_out, "--input", str(wav))
    assert code == 0, stderr
    files = events[-1]["files"]
    assert events[-1]["event"] == "result" and len(files) == 1
    assert Path(files[0]).is_absolute() and Path(files[0]) == (workdir / "rel-out" / "key.json")
    assert Path(files[0]).is_file()
