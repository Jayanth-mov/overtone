"""``run_separate`` in-process with a fake model: precision choice, the Apple-GPU -> CPU
retry, and output failures (which must not trigger that retry).  No weights, no GPU work."""

from __future__ import annotations

import io
import json
from types import SimpleNamespace

import numpy as np
import pytest
import soundfile as sf

torch = pytest.importorskip("torch")

from overtone_separate import backends, engine  # noqa: E402
from overtone_separate import separate as sep_mod  # noqa: E402
from overtone_separate.engine import ChunkPlan, run_overlap_add, triangle_window, virtual_slice  # noqa: E402
from overtone_separate.protocol import Emitter  # noqa: E402
from overtone_separate.registry import MODELS  # noqa: E402
from overtone_separate.separate import OutputError, SeparateOptions, ToolError, _choose_precision, run_separate  # noqa: E402

LENGTH = 30_000  # the fake model is used with htdemucs' spec: 4 sources


class FakeBackend:
    """Splits the mix equally into the model's sources, chunk by chunk; can fail on a device
    after a number of chunks, like an Apple-GPU out-of-memory error would."""

    def __init__(self, calls: list, device, fail_on: dict[str, int]) -> None:
        self.calls = calls
        self.device = device
        self.fail_on = fail_on
        self.load_s = 0.0
        self.nonfinite = 0
        self.fp32_retries = 0

    def load(self) -> None:
        self.calls.append(("load", self.device.type))

    def plan(self, length: int) -> ChunkPlan:
        return ChunkPlan(length=length, chunk=4000, step=3000)

    def separate(self, x, sink, progress=None) -> None:
        self.calls.append(("separate", self.device.type))
        plan = self.plan(x.shape[-1])
        fail_after = self.fail_on.get(self.device.type)

        def chunk_fn(start: int, seg: int) -> np.ndarray:
            if fail_after is not None and start // plan.step >= fail_after:
                raise RuntimeError("MPS backend out of memory (fake)")
            part = virtual_slice(x, start, start + seg, 0)
            return np.stack([part / 4.0] * 4).astype(np.float32)

        run_overlap_add(plan, 4, x.shape[0], chunk_fn, triangle_window(plan.chunk), sink, progress)

    def unload(self) -> None:
        self.calls.append(("unload", self.device.type))


@pytest.fixture
def harness(work_dir, monkeypatch):
    """Patch weights, device selection and the model; returns a runner."""
    src = work_dir / "in.wav"
    rng = np.random.default_rng(0)
    sf.write(str(src), (rng.standard_normal((LENGTH, 2)) * 0.1).astype(np.float32), 44100, subtype="PCM_16")
    calls: list = []
    state = SimpleNamespace(fail_on={}, calls=calls, src=src)

    monkeypatch.setattr(sep_mod, "missing_files", lambda models_dir, spec: [])
    monkeypatch.setattr(sep_mod, "ensure_model", lambda *a, **k: [work_dir / "fake.th"])
    monkeypatch.setattr(engine, "pick_device", lambda requested: torch.device("cpu" if requested == "cpu" else "mps"))
    monkeypatch.setattr(backends, "make_backend",
                        lambda spec, files, device, precision, overlap=None: FakeBackend(calls, device, state.fail_on))

    def run(**kw):
        out = work_dir / "out"
        stream = io.StringIO()
        emitter = Emitter(stream, min_interval_s=0.0)
        opts = SeparateOptions(input=src, out=out, quality="fast", models_dir=work_dir / "models", **kw)
        error = None
        try:
            run_separate(opts, emitter)
        except (ToolError, RuntimeError) as exc:
            error = exc
        events = [json.loads(line) for line in stream.getvalue().splitlines()]
        return SimpleNamespace(out=out, events=events, error=error)

    state.run = run
    return state


def _visible(folder) -> list[str]:
    return sorted(p.name for p in folder.iterdir() if not p.name.startswith("._"))


def test_gpu_failure_is_retried_on_the_cpu_with_moving_progress(harness) -> None:
    harness.fail_on = {"mps": 5}  # the GPU run dies after 5 of 10 chunks
    run = harness.run()
    assert run.error is None
    assert [c for c in harness.calls if c[0] == "separate"] == [("separate", "mps"), ("separate", "cpu")]
    doc = json.loads((run.out / "separation.json").read_text())
    assert doc["tool"]["device"] == "cpu" and doc["num_samples"] == LENGTH
    for name in ("vocals", "drums", "bass", "other"):
        assert sf.info(str(run.out / f"{name}.wav")).frames == LENGTH
    assert _visible(run.out) == ["bass.wav", "drums.wav", "other.wav", "separation.json", "vocals.wav"]
    # The CPU run rewrote every stem completely (nothing left over from the failed GPU attempt).
    mix = sf.read(str(harness.src), dtype="float64")[0]
    total = sum(sf.read(str(run.out / f"{n}.wav"), dtype="float64")[0] for n in ("vocals", "drums", "bass", "other"))
    np.testing.assert_allclose(total, mix, atol=4 / 32768)

    logs = [e for e in run.events if e["event"] == "log"]
    assert any("retrying on the CPU" in e["message"] and e["level"] == "warning" for e in logs)
    progress = [e for e in run.events if e["event"] == "progress"]
    values = [e["progress"] for e in progress]
    assert values == sorted(values) and values[-1] == 1.0
    # After the failure, every CPU chunk must still move the bar (not sit clamped at the
    # point where the GPU run stopped until the CPU run catches up).
    retry_at = next(i for i, e in enumerate(run.events) if e["event"] == "log" and "retrying" in e["message"])
    cpu_chunks = [e["progress"] for e in run.events[retry_at:]
                  if e["event"] == "progress" and e["message"].startswith("Separating (chunk ")
                  and not e["message"].startswith("Separating (chunk 0/")]
    assert len(cpu_chunks) == 10 and all(b > a for a, b in zip(cpu_chunks, cpu_chunks[1:]))


def test_explicit_mps_is_not_retried(harness) -> None:
    """--device mps means the Apple GPU or nothing: the failure is reported, not hidden."""
    harness.fail_on = {"mps": 2}
    run = harness.run(device="mps")
    assert isinstance(run.error, RuntimeError) and "out of memory" in str(run.error)
    assert [c for c in harness.calls if c[0] == "separate"] == [("separate", "mps")]
    assert _visible(run.out) == []


@pytest.mark.parametrize("failure", [
    OSError(28, "No space left on device"),
    sf.LibsndfileError(2, "Error writing stem: "),  # what soundfile raises; a RuntimeError subclass
], ids=["oserror", "libsndfile"])
def test_write_failure_is_not_retried_and_leaves_nothing(harness, monkeypatch, failure) -> None:
    def disk_full(self, block):
        raise failure

    monkeypatch.setattr(sep_mod.StemWriter, "write", disk_full)
    run = harness.run()
    assert isinstance(run.error, OutputError) and run.error.exit_code == 6
    assert "cannot write the stems" in str(run.error)
    assert [c for c in harness.calls if c[0] == "separate"] == [("separate", "mps")]  # no CPU retry
    assert ("unload", "mps") in harness.calls
    assert _visible(run.out) == []  # partial stems removed, no separation.json


def test_unwritable_output_fails_before_the_model_loads(harness, monkeypatch) -> None:
    class Unwritable:
        def __init__(self, *a, **k):
            raise OSError(13, "Permission denied")

    monkeypatch.setattr(sep_mod, "StemWriter", Unwritable)
    run = harness.run()
    assert isinstance(run.error, OutputError) and run.error.exit_code == 6
    assert not [c for c in harness.calls if c[0] == "load"]


@pytest.mark.parametrize("requested, device, arch, expected, warns", [
    ("auto", "mps", "bs_roformer", "fp16", False),
    ("auto", "cpu", "bs_roformer", "fp32", False),
    ("auto", "mps", "demucs", "fp32", False),
    ("fp16", "mps", "bs_roformer", "fp16", False),
    ("fp16", "cpu", "bs_roformer", "fp32", True),
    ("fp16", "mps", "demucs", "fp32", True),  # was reported as fp16 although Demucs ran in fp32
    ("fp32", "mps", "bs_roformer", "fp32", False),
])
def test_precision_is_what_actually_runs(requested, device, arch, expected, warns) -> None:
    stream = io.StringIO()
    spec = MODELS["bs_roformer_sw" if arch == "bs_roformer" else "htdemucs"]
    got = _choose_precision(requested, torch.device(device), spec, Emitter(stream))
    assert got == expected
    assert ("warning" in stream.getvalue()) == warns


def test_unknown_precision_is_a_usage_error() -> None:
    with pytest.raises(ToolError) as info:
        _choose_precision("bf16", torch.device("cpu"), MODELS["htdemucs"], Emitter(io.StringIO()))
    assert info.value.exit_code == 2
