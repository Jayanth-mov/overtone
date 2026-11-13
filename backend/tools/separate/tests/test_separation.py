"""End-to-end separations on the fixtures (slow: runs the real models).

Contract (spec §3.2-3.3, §4.2): exit 0, JSON Lines protocol, ``separation.json`` valid against
``backend/overtone/schema.py``'s ``SeparationFile``, canonical stem names in canonical order,
44.1 kHz stereo PCM16 WAVs with exactly the input's sample count, real per-chunk progress.

Quality: per-stem SDR against the synthetic fixtures' ground-truth stems (printed with
``-s``), regression floors a few dB under the measured values, and the vocals stem must
correlate with the true vocals better than with any other true stem.  On the real 30 s
excerpt the vocals stem must be loud where words are sung and quiet in the word-free gaps.

Run under the ML lock:  scripts/mlrun uv run --project backend/tools/separate pytest -m slow -s
"""

from __future__ import annotations

import importlib.util
import json
import math
import sys
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from conftest import CACHE, FIXTURES, PROJECT_ROOT, TEST_SONGS, rmtree, run_tool
from metrics import evaluate, read
from overtone_separate import __version__
from overtone_separate.registry import CANONICAL_STEMS

pytestmark = pytest.mark.slow

CASES = [("synth_pop", "best"), ("synth_waltz", "best"), ("synth_pop", "fast"), ("synth_waltz", "fast")]
EXPECTED_STEMS = {"best": list(CANONICAL_STEMS), "fast": ["vocals", "drums", "bass", "other"]}
EXPECTED_MODEL = {"best": "BS-RoFormer SW", "fast": "Demucs htdemucs"}

# Regression floors (dB), a few dB under what the models measured on these fixtures
# (see README).  Stems absent from a fixture are checked for leakage instead.
SDR_FLOORS = {
    ("synth_pop", "best"): {"vocals": 7, "drums": 17.5, "bass": 12, "guitar": 2, "piano": 5.5},
    ("synth_waltz", "best"): {"vocals": 17, "drums": 10.5, "bass": 14, "piano": 11.5},
    ("synth_pop", "fast"): {"vocals": 4.5, "drums": 13.5, "bass": 8, "other": 2},
    ("synth_waltz", "fast"): {"vocals": 8.5, "drums": 7, "bass": 10, "other": 4},
}


def _schema():
    """backend/overtone/schema.py, loaded on its own (it only needs pydantic)."""
    path = PROJECT_ROOT / "backend" / "overtone" / "schema.py"
    name = "overtone_schema_for_tests"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[name] = module  # pydantic resolves the string annotations through sys.modules
    spec.loader.exec_module(module)
    return module


_RUNS: dict = {}


def separation(name: str, quality: str):
    """Run (once per session) the separation of fixture or excerpt ``name``."""
    key = (name, quality)
    if key not in _RUNS:
        src = TEST_SONGS / "excerpt_30s.wav" if name == "excerpt" else FIXTURES / name / "mix.flac"
        if not src.is_file():
            pytest.skip(f"{src} is missing (run scripts/fetch-test-songs.sh)")
        out = CACHE / f"sep-{name}-{quality}"
        rmtree(out)
        run = run_tool(["separate", "--input", str(src), "--quality", quality], out, heavy=True)
        run.extra["input"] = src
        _RUNS[key] = run
    return _RUNS[key]


@pytest.mark.parametrize("name, quality", CASES)
def test_output_contract(name: str, quality: str) -> None:
    run = separation(name, quality)
    assert run.returncode == 0, f"exit {run.returncode}: {run.error}\n{run.stderr[-3000:]}"
    assert run.events[-1]["event"] == "result"
    assert not [e for e in run.events if e["event"] == "error"]

    files = [Path(f) for f in run.result["files"]]
    assert files[0].name == "separation.json"
    for f in files:
        assert f.is_absolute() and f.is_file() and f.parent == run.out_dir.resolve()

    doc = json.loads(files[0].read_text())
    schema = _schema()
    sep = schema.SeparationFile.model_validate(doc)  # the backend's own contract
    assert list(sep.stems) == EXPECTED_STEMS[quality]
    assert list(sep.stems) == [s for s in CANONICAL_STEMS if s in sep.stems]
    assert sep.stems == {s: f"{s}.wav" for s in sep.stems}
    assert sep.sample_rate == 44100
    assert [f.name for f in files[1:]] == [f"{s}.wav" for s in sep.stems]
    assert sep.tool.name == "separate" and sep.tool.version == __version__
    assert sep.tool.model == EXPECTED_MODEL[quality]
    assert sep.tool.device in ("mps", "cpu") and sep.tool.elapsed_s > 0

    in_frames = sf.info(str(run.extra["input"])).frames
    assert sep.num_samples == in_frames
    for stem, rel in sep.stems.items():
        info = sf.info(str(run.out_dir / rel))
        assert (info.format, info.subtype, info.samplerate, info.channels) == ("WAV", "PCM_16", 44100, 2), stem
        assert info.frames == in_frames, f"{stem}: {info.frames} frames, input has {in_frames}"
    leftovers = [p.name for p in run.out_dir.iterdir() if p.name.endswith((".partial", ".tmp"))
                 and not p.name.startswith("._")]
    assert not leftovers


@pytest.mark.parametrize("name, quality", CASES)
def test_progress_is_real_and_monotonic(name: str, quality: str) -> None:
    run = separation(name, quality)
    progress = run.of("progress")
    values = [e["progress"] for e in progress]
    assert values == sorted(values) and values[-1] == 1.0
    chunk_msgs = [e["message"] for e in progress if e["message"].startswith("Separating (chunk ")]
    total = int(chunk_msgs[-1].split("/")[1].split(",")[0].rstrip(")"))
    done = [int(m.split(" ")[2].split("/")[0]) for m in chunk_msgs]
    assert total >= 3 and done[-1] == total
    assert len(set(done)) >= min(total, 4), "progress must be reported per chunk"


@pytest.mark.parametrize("name, quality", CASES)
def test_quality_against_ground_truth(name: str, quality: str) -> None:
    run = separation(name, quality)
    assert run.returncode == 0, run.error
    report = evaluate(run.out_dir, FIXTURES / name)
    print(f"\n[{name} / {quality}] SDR dB: {report['sdr']}  leakage dB: {report['leakage_db']}  "
          f"mix-minus-stems: {report['residual_db']} dB  vocal correlations: {report['vocal_corr']}  "
          f"wall {run.elapsed_s:.1f} s")
    (run.out_dir / "quality.json").write_text(json.dumps(report, indent=1))

    for stem, floor in SDR_FLOORS[(name, quality)].items():
        assert report["sdr"][stem] >= floor, f"{stem} SDR {report['sdr'][stem]} dB < {floor} dB"
    # Required: the vocals stem resembles the true vocals more than any other true stem.
    corr = report["vocal_corr"]
    others = {k: v for k, v in corr.items() if k != "vocals"}
    assert corr["vocals"] > max(others.values()), corr
    assert corr["vocals"] > 0.8
    # The stems add back up to the mix (the models do not invent or drop much energy).
    assert report["residual_db"] < -20
    # Instruments that are not in the song stay (nearly) silent.
    for stem, level in report["leakage_db"].items():
        assert level < -30, f"{stem} leaks at {level} dB although the song has no {stem}"


def _word_free_gaps(words: list[dict], duration: float, min_len: float = 0.8, margin: float = 0.15):
    gaps, prev = [], 0.0
    for w in sorted(words, key=lambda w: w["start"]):
        if w["start"] - prev >= min_len:
            gaps.append((prev + margin, w["start"] - margin))
        prev = max(prev, w["end"])
    if duration - prev >= min_len:
        gaps.append((prev + margin, duration - margin))
    return gaps


@pytest.mark.parametrize("quality", ["fast", "best"])
def test_real_excerpt_vocals_follow_the_lyrics(quality: str) -> None:
    """Is It Right? (CC BY-SA): vocals are loud while words are sung, quiet in the gaps."""
    meta_path = TEST_SONGS / "excerpt_30s.json"
    if not meta_path.is_file():
        pytest.skip("run scripts/fetch-test-songs.sh")
    run = separation("excerpt", quality)
    assert run.returncode == 0, run.error
    meta = json.loads(meta_path.read_text())
    vocals = read(run.out_dir / "vocals.wav")
    sr = 44100

    def level(a: float, b: float) -> float:
        seg = vocals[:, int(a * sr):int(b * sr)].astype(np.float64)
        return 10 * math.log10(float(np.mean(np.square(seg))) + 1e-12)

    sung = 10 * math.log10(np.mean([10 ** (level(l["start"] + 0.1, l["end"] - 0.1) / 10) for l in meta["lines"]]))
    gaps = _word_free_gaps(meta["words"], meta["duration_s"])
    assert len(gaps) >= 3, "the excerpt should have word-free gaps"
    levels = [level(a, b) for a, b in gaps]
    print(f"\n[excerpt / {quality}] vocals while singing {sung:.1f} dBFS; word-free gaps "
          f"{[round(v, 1) for v in levels]} dBFS")
    # Typical gap ~30 dB below the singing (measured); some gaps hold reverb tails or
    # backing vocals, so every gap only needs to be clearly quieter.
    assert sung - float(np.median(levels)) > 20
    assert sung - max(levels) > 6
    # And the stems still add up to the mix.
    mix = read(run.extra["input"])
    total = sum(read(run.out_dir / f"{s}.wav") for s in EXPECTED_STEMS[quality])
    residual = 10 * math.log10(np.square(mix - total, dtype=np.float64).sum() / np.square(mix, dtype=np.float64).sum())
    assert residual < -20


def _clip(src: Path, dst: Path, start_s: float, dur_s: float) -> Path:
    data, sr = sf.read(str(src), dtype="int16", always_2d=True)
    sf.write(str(dst), data[int(start_s * sr):int((start_s + dur_s) * sr)], sr, subtype="PCM_16")
    return dst


def test_mps_matches_cpu_for_demucs(work_dir) -> None:
    """End-to-end check of the MPS Conv1d work-around: GPU and CPU stems must agree."""
    clip = _clip(FIXTURES / "synth_waltz" / "mix.flac", work_dir / "clip.wav", 5.0, 12.0)
    runs = {dev: run_tool(["separate", "--input", str(clip), "--quality", "fast", "--device", dev],
                          work_dir / dev, heavy=True) for dev in ("cpu", "mps")}
    for dev, run in runs.items():
        assert run.returncode == 0, f"{dev}: {run.error}"
        assert json.loads((run.out_dir / "separation.json").read_text())["tool"]["device"] == dev
    for stem in EXPECTED_STEMS["fast"]:
        a, b = read(work_dir / "cpu" / f"{stem}.wav"), read(work_dir / "mps" / f"{stem}.wav")
        err = np.square(a.astype(np.float64) - b).sum()
        snr = 10 * math.log10(np.square(a.astype(np.float64)).sum() / max(err, 1e-20))
        assert snr > 50, f"{stem}: MPS and CPU differ (SNR {snr:.1f} dB)"


def test_mps_matches_cpu_for_roformer(work_dir) -> None:
    """The default model on the Apple GPU (float32 and the default float16) against the CPU:
    guards the GPU path of `best` against MPS numerics bugs like the Conv1d one Demucs hit."""
    clip = _clip(FIXTURES / "synth_pop" / "mix.flac", work_dir / "clip.wav", 20.0, 6.0)  # one chunk
    variants = {"cpu": ["--device", "cpu"], "mps-fp32": ["--device", "mps", "--precision", "fp32"],
                "mps-fp16": ["--device", "mps"]}
    for name, extra in variants.items():
        run = run_tool(["separate", "--input", str(clip), "--quality", "best", *extra], work_dir / name, heavy=True)
        assert run.returncode == 0, f"{name}: {run.error}"
    # Measured on this clip: float32 69-93 dB, float16 38-64 dB per stem (the Conv1d bug gave ~-3 dB).
    floors = {"mps-fp32": 55.0, "mps-fp16": 30.0}
    for stem in EXPECTED_STEMS["best"]:
        a = read(work_dir / "cpu" / f"{stem}.wav").astype(np.float64)
        if np.square(a).sum() < 1e-6 * a.size:  # (nearly) silent stem: SNR is meaningless
            continue
        for name, floor in floors.items():
            err = np.square(a - read(work_dir / name / f"{stem}.wav")).sum()
            snr = 10 * math.log10(np.square(a).sum() / max(err, 1e-20))
            assert snr > floor, f"{stem}: {name} differs from the CPU (SNR {snr:.1f} dB < {floor} dB)"


@pytest.mark.parametrize("quality", ["fast", "best"])
def test_very_short_input(work_dir, quality: str) -> None:
    """Shorter than one chunk (and than the padding): still exactly as many samples out."""
    clip = _clip(FIXTURES / "synth_waltz" / "mix.flac", work_dir / "short.wav", 1.0, 0.5)
    run = run_tool(["separate", "--input", str(clip), "--quality", quality], work_dir / "out", heavy=True)
    assert run.returncode == 0, run.error
    for stem in EXPECTED_STEMS[quality]:
        assert sf.info(str(work_dir / "out" / f"{stem}.wav")).frames == 22050
