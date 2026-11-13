"""Full-song benchmark of both qualities (opt in: OVERTONE_SEPARATE_BENCH=1, takes ~6 min).

Song: Josh Woodward, "Let It In" (CC BY 4.0), 241.6 s, from data/test-songs/.  It is first
converted to the canonical audio.wav format (44.1 kHz stereo PCM16) with ffmpeg, as the
backend's ingest stage does.  Wall time, device, model load time, separation time and peak
memory (the process's physical footprint, which includes Apple-GPU buffers, plus the
classic peak RSS from /usr/bin/time) are written to .cache/separate/benchmark.json.

    OVERTONE_SEPARATE_BENCH=1 scripts/mlrun uv run --project backend/tools/separate \\
        pytest tests/test_benchmark.py -s
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import time

import pytest
import soundfile as sf

from conftest import CACHE, TEST_SONGS, rmtree, run_tool

pytestmark = [pytest.mark.benchmark, pytest.mark.slow,
              pytest.mark.skipif(os.environ.get("OVERTONE_SEPARATE_BENCH") != "1",
                                 reason="set OVERTONE_SEPARATE_BENCH=1 to run the full-song benchmark")]

SONG = TEST_SONGS / "let_it_in.mp3"
BENCH_DIR = CACHE.parent / "bench"
REPORT = CACHE.parent / "benchmark.json"
LIMITS_S = {"fast": 120, "best": 600}  # generous ceilings; targets are ~1 and ~6 minutes


def _ffmpeg() -> str:
    for cand in (shutil.which("ffmpeg"), "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"):
        if cand and os.path.exists(cand):
            return cand
    pytest.skip("ffmpeg not found")


@pytest.fixture(scope="module")
def song_wav():
    if not SONG.is_file():
        pytest.skip("run scripts/fetch-test-songs.sh")
    BENCH_DIR.mkdir(parents=True, exist_ok=True)
    wav = BENCH_DIR / "let_it_in.wav"
    if not wav.is_file():
        subprocess.run([_ffmpeg(), "-hide_banner", "-nostdin", "-y", "-v", "error", "-i", str(SONG), "-vn",
                        "-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le", "-f", "wav", str(wav)], check=True)
    return wav


def _parse_time_l(stderr: str) -> dict:
    out = {}
    m = re.search(r"(\d+)\s+maximum resident set size", stderr)
    if m:
        out["peak_rss_gib_time"] = round(int(m.group(1)) / 2**30, 2)
    m = re.search(r"(\d+)\s+peak memory footprint", stderr)
    if m:
        out["peak_footprint_gib_time"] = round(int(m.group(1)) / 2**30, 2)
    return out


def _parse_logs(run) -> dict:
    out = {}
    for ev in run.of("log"):
        msg = ev["message"]
        m = re.search(r"model load ([\d.]+) s, (\d+) chunks in ([\d.]+) s \(([\d.]+)x", msg)
        if m:
            out.update(load_s=float(m.group(1)), chunks=int(m.group(2)), separate_s=float(m.group(3)),
                       realtime_factor=float(m.group(4)))
        m = re.search(r"\(\s*(fp16|fp32)\)", msg)
        if m:
            out["precision"] = m.group(1)
        if msg.startswith("memory: "):
            for key, val in re.findall(r"(\w+_gib) ([\d.]+)", msg):
                out[key] = float(val)
            m = re.search(r"mix minus sum of stems: (-?[\d.]+) dB", msg)
            if m:
                out["residual_db"] = float(m.group(1))
    return out


@pytest.mark.parametrize("quality", ["fast", "best"])
def test_full_song_benchmark(song_wav, quality: str) -> None:
    out = BENCH_DIR / f"out-{quality}"
    rmtree(out)
    started = time.monotonic()
    run = run_tool(["separate", "--input", str(song_wav), "--quality", quality], out, heavy=True,
                   prefix=["/usr/bin/time", "-l"])
    wall = time.monotonic() - started
    assert run.returncode == 0, f"{run.error}\n{run.stderr[-2000:]}"
    sep = json.loads((out / "separation.json").read_text())
    frames = sf.info(str(song_wav)).frames
    assert sep["num_samples"] == frames
    for rel in sep["stems"].values():
        assert sf.info(str(out / rel)).frames == frames

    entry = {
        "song": SONG.name, "duration_s": round(frames / 44100, 2), "quality": quality, "model": sep["tool"]["model"],
        "device": sep["tool"]["device"], "tool_elapsed_s": sep["tool"]["elapsed_s"],
        "wall_s_including_python_start": round(wall, 1), "stems": list(sep["stems"]),
        **_parse_logs(run), **_parse_time_l(run.stderr),
    }
    report = json.loads(REPORT.read_text()) if REPORT.is_file() else {}
    report[quality] = entry
    REPORT.write_text(json.dumps(report, indent=1))
    print(f"\n[benchmark {quality}] " + json.dumps(entry))
    assert sep["tool"]["elapsed_s"] < LIMITS_S[quality]
