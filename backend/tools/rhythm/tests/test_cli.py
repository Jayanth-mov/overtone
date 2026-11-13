"""The command-line contract (docs/spec.md §3.2): JSON Lines on stdout, result/error, exit codes,
and result files that the backend's own validator accepts."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys

import numpy as np
import pytest
import soundfile as sf
from conftest import FIXTURES, ROOT, TOOL_DIR, checkpoint_present, requires_model, result_files, run_cli


def test_usage_error_is_an_error_event() -> None:
    code, events, _ = run_cli("beats", "--out", "x")  # --input missing
    assert code == 2
    assert events[-1]["event"] == "error" and "--input" in events[-1]["message"]
    code, events, _ = run_cli("dance", "--out", "x")
    assert code == 2 and events[-1]["event"] == "error"


def test_missing_and_unreadable_inputs(tmp_path) -> None:
    code, events, _ = run_cli("sections", "--out", str(tmp_path), "--input", str(tmp_path / "nope.wav"),
                              "--beats", str(tmp_path / "nope.json"))
    assert code == 1 and "beats file not found" in events[-1]["message"]
    bad = tmp_path / "beats.json"
    bad.write_text('{"beats": [1.0, "two"]}')
    wav = tmp_path / "a.wav"
    sf.write(wav, np.zeros(22050, dtype=np.float32), 22050)
    code, events, _ = run_cli("sections", "--out", str(tmp_path), "--input", str(wav), "--beats", str(bad))
    assert code == 1 and "non-numeric" in events[-1]["message"]
    junk = tmp_path / "junk.wav"
    junk.write_bytes(b"this is not audio")
    bad.write_text('{"beats": [], "downbeats": []}')
    code, events, _ = run_cli("sections", "--out", str(tmp_path), "--input", str(junk), "--beats", str(bad))
    assert code == 1 and events[-1]["event"] == "error"
    assert not (tmp_path / "sections.json").exists()


def test_sections_without_beats_still_cover_the_song(tmp_path) -> None:
    """No beats at all (silence, free time): sections still cover [0, duration]."""
    rng = np.random.default_rng(1)
    y = (0.1 * rng.standard_normal(22050 * 40)).astype(np.float32)
    wav = tmp_path / "noise.wav"
    sf.write(wav, y, 22050)
    beats = tmp_path / "beats.json"
    beats.write_text(json.dumps({"tool": {}, "beats": [], "downbeats": []}))
    code, events, err = run_cli("sections", "--out", str(tmp_path), "--input", str(wav), "--beats", str(beats))
    assert code == 0, err
    assert result_files(events) == [str(tmp_path / "sections.json")]
    secs = json.loads((tmp_path / "sections.json").read_text())["sections"]
    assert secs[0]["start"] == 0.0 and secs[-1]["end"] == pytest.approx(40.0)
    assert all(a["end"] == b["start"] for a, b in zip(secs, secs[1:]))
    assert any("pseudo-beat" in e.get("message", "") for e in events if e["event"] == "log")


def test_sections_on_a_clip_shorter_than_one_pseudo_beat(tmp_path) -> None:
    """0.3 s without beats used to fail with an IndexError; it is one section now."""
    wav = tmp_path / "blip.wav"
    sf.write(wav, (0.1 * np.random.default_rng(2).standard_normal(13230)).astype(np.float32), 44100)
    beats = tmp_path / "beats.json"
    beats.write_text(json.dumps({"tool": {}, "beats": [], "downbeats": []}))
    code, events, err = run_cli("sections", "--out", str(tmp_path), "--input", str(wav), "--beats", str(beats))
    assert code == 0, err
    secs = json.loads((tmp_path / "sections.json").read_text())["sections"]
    assert secs == [{"start": 0.0, "end": 0.3, "label": "A"}]


@pytest.mark.skipif(not checkpoint_present("small0"), reason="small0 not downloaded")
def test_beats_on_clips_shorter_than_the_spectrogram_window(tmp_path) -> None:
    """Under 512 samples at 22.05 kHz the centred STFT used to raise (after a pointless MPS->CPU
    retry); such clips are zero-padded now and simply have no beats past their end."""
    for name, n in (("10ms", 441), ("5samples", 5), ("0.3s", 13230)):
        wav = tmp_path / f"{name}.wav"
        sf.write(wav, (0.1 * np.random.default_rng(4).standard_normal(n)).astype(np.float32), 44100)
        out = tmp_path / name
        code, events, err = run_cli("beats", "--out", str(out), "--input", str(wav), "--quality", "fast")
        assert code == 0, err[-2000:]
        assert not any(e["event"] == "log" and "retrying on the CPU" in e["message"] for e in events)
        doc = json.loads((out / "beats.json").read_text())
        assert all(0.0 <= t <= n / 44100 for t in doc["beats"]) and set(doc["downbeats"]) <= set(doc["beats"])


def test_one_sample_input_is_a_clean_error(tmp_path) -> None:
    wav = tmp_path / "one.wav"
    sf.write(wav, np.array([0.1], dtype=np.float32), 44100)
    beats = tmp_path / "beats.json"
    beats.write_text(json.dumps({"tool": {}, "beats": [], "downbeats": []}))
    code, events, _ = run_cli("sections", "--out", str(tmp_path), "--input", str(wav), "--beats", str(beats))
    assert code == 1 and "too short" in events[-1]["message"]
    assert not (tmp_path / "sections.json").exists()


class _FakeResponse:
    """Stands in for an HTTP response: serves ``body``, then optionally fails mid-stream."""

    def __init__(self, body: bytes, fail_after: int | None = None) -> None:
        self.body, self.pos, self.fail_after = body, 0, fail_after
        self.headers = {"Content-Length": str(len(body))}

    def read(self, n: int) -> bytes:
        import http.client

        if self.fail_after is not None and self.pos >= self.fail_after:
            raise http.client.IncompleteRead(self.body[:self.pos], len(self.body) - self.pos)
        chunk = self.body[self.pos:self.pos + min(n, 1000)]
        self.pos += len(chunk)
        return chunk

    def __enter__(self):
        return self

    def __exit__(self, *exc) -> None:
        return None


def test_download_retries_a_cut_connection_and_never_leaves_a_part_file(tmp_path, monkeypatch) -> None:
    import hashlib

    from overtone_rhythm import models as M

    body = bytes(range(256)) * 20
    fake = M.Checkpoint("fake0", hashlib.sha256(body).hexdigest(), len(body))
    monkeypatch.setattr(M.time, "sleep", lambda s: None)
    calls = []

    def flaky(req, timeout, context):
        calls.append(req.full_url)
        return _FakeResponse(body, fail_after=2000 if len(calls) == 1 else None)  # cut once, then fine

    monkeypatch.setattr(M.urllib.request, "urlopen", flaky)
    dest = tmp_path / "rhythm" / fake.filename
    M.download(fake, dest)
    assert len(calls) == 2 and dest.read_bytes() == body
    assert not dest.with_name(dest.name + ".part").exists()

    def always_cut(req, timeout, context):
        return _FakeResponse(body, fail_after=1000)

    monkeypatch.setattr(M.urllib.request, "urlopen", always_cut)
    dest2 = tmp_path / "other" / fake.filename
    with pytest.raises(M.ModelError, match="could not download"):
        M.download(fake, dest2, attempts=2)
    assert not dest2.exists() and not dest2.with_name(dest2.name + ".part").exists()

    def corrupt(req, timeout, context):
        return _FakeResponse(b"x" * len(body))  # right size, wrong bytes

    monkeypatch.setattr(M.urllib.request, "urlopen", corrupt)
    with pytest.raises(M.ModelError, match="SHA-256"):
        M.download(fake, dest2, attempts=1)
    assert not dest2.exists() and not dest2.with_name(dest2.name + ".part").exists()


def test_a_damaged_checkpoint_is_reported_as_such(tmp_path, monkeypatch) -> None:
    """``beats`` checks only the size up front; a same-size damaged file used to fail inside
    torch.load, be retried on the CPU as if MPS were at fault, and end in a cryptic error."""
    import hashlib
    import io

    from overtone_rhythm import __main__ as cli
    from overtone_rhythm import models as M

    good = b"real weights" * 100
    fake = M.Checkpoint("small0", hashlib.sha256(good).hexdigest(), len(good))
    monkeypatch.setitem(M.CHECKPOINTS, "small0", fake)
    path = tmp_path / "models" / "rhythm" / fake.filename
    path.parent.mkdir(parents=True)
    path.write_bytes(b"x" * len(good))  # right size, wrong bytes
    clip = tmp_path / "clip.wav"
    sf.write(clip, np.zeros(22050, dtype=np.float32), 22050)
    stream = io.StringIO()
    code = cli.main(["beats", "--out", str(tmp_path / "out"), "--input", str(clip), "--quality", "fast",
                     "--models-dir", str(tmp_path / "models")], stream=stream)
    events = [json.loads(line) for line in stream.getvalue().splitlines()]
    assert code == 1 and events[-1]["event"] == "error"
    assert "damaged" in events[-1]["message"] and "checksum mismatch" in events[-1]["message"]
    assert not any("retrying on the CPU" in e.get("message", "") for e in events)


def backend_validate(beats_json: str | None, sections_json: str | None) -> subprocess.CompletedProcess:
    uv = shutil.which("uv") or str(ROOT / ".tools" / "bin" / "uv")
    env = {k: v for k, v in os.environ.items() if k not in ("VIRTUAL_ENV", "PYTHONPATH")}
    code = ("import sys\nfrom pathlib import Path\nfrom overtone.schema import BeatsFile, SectionsFile\n"
            "from overtone.tools import validate_file\n"
            "if sys.argv[1]: validate_file(Path(sys.argv[1]), BeatsFile)\n"
            "if sys.argv[2]: validate_file(Path(sys.argv[2]), SectionsFile)\nprint('valid')\n")
    return subprocess.run([uv, "run", "--project", str(ROOT / "backend"), "python", "-c", code,
                           beats_json or "", sections_json or ""], cwd=ROOT, env=env, capture_output=True,
                          text=True, timeout=600, check=False)


needs_backend = pytest.mark.skipif(not (ROOT / "backend" / ".venv").is_dir(), reason="backend env not set up")


@needs_backend
@requires_model
def test_outputs_pass_the_backend_validator(beats_output, tmp_path) -> None:
    beats_json = beats_output("synth_pop")["_path"]
    code, events, err = run_cli("sections", "--out", str(tmp_path), "--input",
                                str(FIXTURES / "synth_pop" / "mix.flac"), "--beats", beats_json)
    assert code == 0, err
    proc = backend_validate(beats_json, str(tmp_path / "sections.json"))
    assert proc.returncode == 0 and "valid" in proc.stdout, proc.stderr[-2000:]


@needs_backend
def test_backend_validator_rejects_extra_fields(tmp_path) -> None:
    """Guards the guard: the contract forbids unknown fields, so our files must not add any."""
    bad = tmp_path / "beats.json"
    bad.write_text(json.dumps({"tool": {"name": "rhythm", "version": "0", "model": "m", "device": "cpu",
                                        "elapsed_s": 1.0}, "beats": [1.0], "downbeats": [1.0], "tempo": 120}))
    proc = backend_validate(str(bad), None)
    assert proc.returncode != 0 and "tempo" in proc.stderr


@requires_model
def test_setup_verifies_the_checkpoint_offline(tmp_path) -> None:
    code, events, err = run_cli("setup", "--out", str(tmp_path), "--quality", "best", "--device", "cpu")
    assert code == 0, err
    files = result_files(events)
    assert len(files) == 1 and files[0].endswith("rhythm/beat_this-final0.ckpt")
    assert any("SHA-256 verified" in e.get("message", "") for e in events)


@pytest.mark.skipif(not checkpoint_present("small0"), reason="small0 not downloaded")
def test_beats_fast_quality_on_a_short_clip(tmp_path) -> None:
    y, sr = sf.read(FIXTURES / "synth_pop" / "mix.flac", dtype="float32", frames=44100 * 12)
    clip = tmp_path / "clip.wav"
    sf.write(clip, y, sr)
    code, events, err = run_cli("beats", "--out", str(tmp_path), "--input", str(clip), "--quality", "fast",
                                "--device", "cpu")
    assert code == 0, err
    doc = json.loads((tmp_path / "beats.json").read_text())
    assert doc["tool"]["model"] == "Beat This! small0" and doc["tool"]["device"] == "cpu"
    assert 15 <= len(doc["beats"]) <= 20  # 96 BPM from 0.5 s to 12 s
    assert set(doc["downbeats"]) <= set(doc["beats"])
    progress = [e["progress"] for e in events if e["event"] == "progress"]
    assert progress == sorted(progress) and all(0 <= p <= 1 for p in progress)


def test_tool_runs_from_its_project_folder() -> None:
    """The job runner runs ``python -m overtone_rhythm`` with the tool folder as cwd."""
    assert (TOOL_DIR / "overtone_rhythm" / "__main__.py").is_file()
    proc = subprocess.run([sys.executable, "-m", "overtone_rhythm", "--version"], cwd=TOOL_DIR,
                          capture_output=True, text=True, check=False)
    assert proc.returncode == 0 and "overtone-rhythm" in (proc.stdout + proc.stderr)


@pytest.mark.skipif(not checkpoint_present("small0"), reason="small0 not downloaded")
def test_beats_fall_back_to_the_cpu_when_mps_fails(tmp_path, monkeypatch) -> None:
    import io

    from overtone_rhythm import __main__ as cli
    from overtone_rhythm import beats as B

    y, sr = sf.read(FIXTURES / "synth_waltz" / "mix.flac", dtype="float32", frames=44100 * 8)
    clip = tmp_path / "clip.wav"
    sf.write(clip, y, sr)
    real = B.activations

    def flaky(model, samples, sr_, device, report=None):
        if device != "cpu":
            raise RuntimeError("MPS backend out of memory (simulated)")
        return real(model, samples, sr_, device, report)

    monkeypatch.setattr(B, "choose_device", lambda requested: ("mps", None))
    monkeypatch.setattr(B, "activations", flaky)
    stream = io.StringIO()
    code = cli.main(["beats", "--out", str(tmp_path), "--input", str(clip), "--quality", "fast"], stream=stream)
    events = [json.loads(line) for line in stream.getvalue().splitlines()]
    assert code == 0 and events[-1]["event"] == "result"
    assert any(e["event"] == "log" and e["level"] == "warning" and "retrying on the CPU" in e["message"]
               for e in events)
    doc = json.loads((tmp_path / "beats.json").read_text())
    assert doc["tool"]["device"] == "cpu" and len(doc["beats"]) >= 10
