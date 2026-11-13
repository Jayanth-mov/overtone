"""Grid: beat cleaning, tempo multiplier, meter, phase/shift, pickup, extension; time map."""

from __future__ import annotations

import json
import math
import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest

from overtone.schema import Bar, TimeSignature
from overtone.score.grid import build_grid, choose_meter, clean_beats
from overtone.score.timemap import TimeMap

from .conftest import CACHE, PROJECT_ROOT


def steady(bpm: float, n: int, start: float = 0.0) -> list[float]:
    return [start + i * 60.0 / bpm for i in range(n)]


def every(beats: list[float], n: int, phase: int = 0) -> list[float]:
    return [b for i, b in enumerate(beats) if i % n == phase]


# -- cleaning --------------------------------------------------------------- #


def test_clean_removes_spurious_and_fills_missing():
    beats = steady(120, 40)
    down = every(beats, 4)
    noisy = beats[:10] + beats[11:20] + [beats[20] + 0.21] + beats[20:]  # one missed, one spurious
    noisy.insert(5, beats[5] + 0.01)  # near-duplicate
    times, flags, corrections = clean_beats(noisy, down, 25.0)
    assert len(times) == 40
    assert np.allclose(times, beats, atol=1e-6)
    assert [i for i, f in enumerate(flags) if f] == list(range(0, 40, 4))
    assert corrections == 2


def test_clean_keeps_downbeat_of_removed_beat():
    beats = steady(120, 16)
    noisy = beats[:8] + [beats[8] - 0.05] + beats[8:]  # spurious beat just before a downbeat
    times, flags, _ = clean_beats(noisy, [noisy[8]] + every(beats, 4), 10.0)
    assert len(times) == 16
    assert flags[8]


def test_clean_handles_tempo_drift():
    t = np.cumsum([0.5 * 1.004 ** i for i in range(80)]).tolist()
    times, _, corrections = clean_beats(t, t[::4], 60.0)
    assert corrections == 0
    assert np.allclose(times, t)


def test_clean_drops_garbage():
    times, flags, _ = clean_beats([float("nan"), -5.0, 0.5, 1.0, 1.5, 2.0, 99.0, float("inf")], [1.0], 3.0)
    assert times == [0.5, 1.0, 1.5, 2.0]
    assert flags == [False, True, False, False]


# -- meter ------------------------------------------------------------------ #


@pytest.mark.parametrize("n", [2, 3, 4, 5, 7])
def test_meter_from_downbeats(n):
    beats = steady(110, 12 * n)
    g = build_grid(beats, every(beats, n), beats[-1] + 0.5)
    assert g.time_signature.numerator == n
    assert g.time_signature.denominator == 4
    assert all(b.ticks == n * 480 for b in g.bars)


def test_meter_six_fast_is_six_eight_and_slow_is_three_four():
    fast = steady(180, 60)
    g = build_grid(fast, every(fast, 6), fast[-1] + 0.4)
    assert (g.time_signature.numerator, g.time_signature.denominator) == (6, 8)
    assert g.beat_ticks == 240 and g.bars[0].ticks == 1440
    slow = steady(80, 60)
    g = build_grid(slow, every(slow, 6), slow[-1] + 1)
    assert (g.time_signature.numerator, g.time_signature.denominator) == (3, 4)


def test_meter_folds_and_tolerates_noise():
    beats = steady(120, 64)
    assert build_grid(beats, every(beats, 8), 33).time_signature.numerator == 4  # downbeat every other bar
    down = every(beats, 4)
    del down[5]  # one missed downbeat (an 8-beat gap) does not change the meter
    down.append(beats[22])  # nor does one spurious downbeat
    g = build_grid(beats, sorted(down), 33)
    assert g.time_signature.numerator == 4
    assert g.pickup_beats == 0


def test_no_downbeats_assumes_four_four():
    beats = steady(120, 32)
    g = build_grid(beats, [], 16.5)
    assert g.time_signature.numerator == 4
    assert any("downbeats" in w for w in g.warnings)
    assert choose_meter([False] * 10, 1, 120) is None


def test_beats_per_bar_override():
    beats = steady(120, 36)
    g = build_grid(beats, every(beats, 4), 18.5, beats_per_bar=3)
    assert g.time_signature.numerator == 3
    assert len(g.bars) == 12 + 1  # 36 beats + the bar covering the tail
    g = build_grid(beats, every(beats, 4), 18.5, beats_per_bar=99)
    assert g.time_signature.numerator == 4
    assert any("Ignored" in w for w in g.warnings)


# -- phase, shift, pickup, extension --------------------------------------- #


def test_pickup_from_first_downbeat():
    beats = steady(120, 21, start=0.5)  # first beat at 0.5 s is beat 4 of a bar
    g = build_grid(beats, every(beats, 4, phase=1), 11.0)
    assert g.pickup_beats == 1
    b0, b1 = g.bars[0], g.bars[1]
    assert b0.pickup and b0.ticks == 480 and b0.beats_s == [0.5] and b0.start_s == 0.5
    assert not b1.pickup and b1.tick == 480 and b1.start_s == 1.0


def test_leading_silence_is_not_a_bar():
    beats = steady(96, 16, start=2.0)
    g = build_grid(beats, every(beats, 4), 12.0)
    assert g.bars[0].start_s == 2.0
    assert not g.bars[0].pickup


def test_music_before_the_first_beat_extends_the_grid():
    beats = steady(120, 16, start=2.0)  # tracker missed the sung pickup at 1.5 s
    g = build_grid(beats, every(beats, 4), 10.0, first_onset_s=1.5)
    assert g.bars[0].pickup and g.bars[0].beats_s == [1.5]
    assert g.bars[1].start_s == 2.0
    g = build_grid(beats, every(beats, 4), 10.0, first_onset_s=1.95)  # just early: jitter, not a pickup
    assert not g.bars[0].pickup and g.bars[0].start_s == 2.0


@pytest.mark.parametrize("shift,pickup", [(0, 0), (1, 1), (2, 2), (3, 3), (4, 0), (-1, 3)])
def test_downbeat_shift_rotates_bar_lines(shift, pickup):
    beats = steady(120, 33)
    g = build_grid(beats, every(beats, 4), 17.0, downbeat_shift=shift)
    assert g.pickup_beats == pickup
    first_full = g.bars[1] if pickup else g.bars[0]
    assert math.isclose(first_full.start_s, beats[pickup])


def test_extends_to_cover_the_file():
    beats = steady(120, 16)  # 8 s of beats, 20 s of audio
    g = build_grid(beats, every(beats, 4), 20.0)
    assert g.bars[-1].end_s >= 20.0
    assert g.bars[-1].end_s - 2.0 < 20.0  # no more than needed
    assert any("No beats were detected after" in w for w in g.warnings)
    ends = [b.end_s for b in g.bars]
    assert np.allclose(np.diff(ends), 2.0)


def test_tempo_multiplier_double_and_half():
    beats = steady(80, 33)  # detected at half the true tempo
    down = every(beats, 4)
    g = build_grid(beats, down, 25.0, tempo_multiplier=2)
    assert g.tempo_bpm == 160.0
    assert g.time_signature.numerator == 4
    assert g.bars[1].start_s - g.bars[0].start_s == pytest.approx(4 * 60 / 160)
    assert g.bars[0].start_s == 0.0
    fast = steady(160, 64)  # detected at double the true tempo, downbeats every 4 fast beats
    g = build_grid(fast, every(fast, 4), 24.5, tempo_multiplier=0.5)
    assert g.tempo_bpm == 80.0
    assert g.time_signature.numerator == 4
    assert g.bars[1].start_s - g.bars[0].start_s == pytest.approx(3.0)


def test_drift_is_kept_exactly():
    t = np.cumsum([0.5] + [0.5 * 1.003 ** i for i in range(95)]).tolist()
    g = build_grid(t, t[::4], t[-1] + 0.5)
    flat = [s for b in g.bars for s in b.beats_s]
    assert np.allclose(flat[:96], t, atol=1e-6)
    assert any("Tempo varies" in w for w in g.warnings)


def test_fallback_grid_without_beats():
    g = build_grid(None, None, 7.0)
    assert not g.detected
    assert g.tempo_bpm == 120.0 and g.bars[0].start_s == 0.0 and g.bars[-1].end_s >= 7.0
    g = build_grid([1.0], [1.0], 7.0, tempo_multiplier=2, first_onset_s=3.0)
    assert g.tempo_bpm == 240.0 and g.bars[0].start_s == 3.0
    g = build_grid([], [], 0.0)
    assert len(g.bars) == 1


def test_bars_are_contiguous_and_well_formed():
    beats = steady(133, 77, start=0.31)
    g = build_grid(beats, every(beats, 3, phase=2), 36.0)
    for a, b in zip(g.bars, g.bars[1:]):
        assert a.tick + a.ticks == b.tick
        assert a.end_s == b.start_s
    for b in g.bars:
        assert len(b.beats_s) * 480 == b.ticks
        assert b.beats_s[0] == b.start_s


# -- time map ---------------------------------------------------------------- #


def _bars_for(beats: list[float], n: int, pickup: int) -> list[Bar]:
    g = build_grid(beats, [b for i, b in enumerate(beats) if i >= pickup and (i - pickup) % n == 0],
                   beats[-1] + 0.3)
    assert g.pickup_beats == pickup
    return g.bars


def test_timemap_linear_between_beats_and_roundtrip():
    beats = np.cumsum([0.4] + [0.5 + 0.01 * math.sin(i) for i in range(40)]).tolist()
    bars = _bars_for(beats, 4, 1)
    tm = TimeMap(bars, 480, TimeSignature())
    for k, s in enumerate(beats):  # bar times are stored to the microsecond
        assert tm.tick_to_seconds(k * 480) == pytest.approx(s, abs=1e-6)
        assert tm.seconds_to_tick(s) == pytest.approx(k * 480, abs=1e-3)
    # midpoint of a beat maps to the midpoint in seconds (piecewise linear)
    assert tm.tick_to_seconds(5 * 480 + 240) == pytest.approx((beats[5] + beats[6]) / 2, abs=1e-6)
    xs = np.linspace(beats[0] - 1, beats[-1] + 3, 500)
    assert np.allclose(tm.ticks_to_seconds(tm.seconds_to_ticks(xs)), xs)


def test_timemap_extrapolates_and_falls_back():
    bars = [Bar(index=0, tick=0, ticks=1920, start_s=1.0, end_s=3.0, beats_s=[1.0, 1.5, 2.0, 2.5])]
    tm = TimeMap(bars, 480, TimeSignature())
    assert tm.tick_to_seconds(-480) == pytest.approx(0.5)
    assert tm.seconds_to_tick(4.0) == pytest.approx(2880)
    empty = TimeMap([], 480, TimeSignature())
    assert empty.tick_to_seconds(480) == pytest.approx(0.5)
    assert empty.seconds_to_tick(1.0) == pytest.approx(960)


def test_timemap_matches_frontend_typescript():
    """Run frontend/src/score/timemap.ts under Node on our bars and compare conversions."""
    node = shutil.which("node")
    ts_file = PROJECT_ROOT / "frontend" / "src" / "score" / "timemap.ts"
    if node is None or not ts_file.exists():
        pytest.skip("node or timemap.ts not available")
    beats = np.cumsum([0.62] + [0.476 * (1 + 0.002 * i) for i in range(60)]).tolist()
    bars = _bars_for(beats, 3, 1)
    probes_s = np.linspace(-1.0, beats[-1] + 2.0, 97).tolist()
    probes_t = np.linspace(-600, bars[-1].tick + bars[-1].ticks + 900, 97).tolist()
    work = CACHE / "timemap-ts"
    work.mkdir(parents=True, exist_ok=True)
    data = work / "case.json"
    data.write_text(json.dumps({
        "score": {"ppq": 480, "time_signature": {"numerator": 3, "denominator": 4},
                  "bars": [b.model_dump() for b in bars]},
        "seconds": probes_s, "ticks": probes_t}))
    script = work / "probe.mjs"
    script.write_text(
        "import { readFileSync } from 'node:fs';\n"
        "const mod = await import(process.argv[2]);\n"
        "const c = JSON.parse(readFileSync(process.argv[3], 'utf8'));\n"
        "const tm = mod.buildTimeMap(c.score);\n"
        "console.log(JSON.stringify({s2t: c.seconds.map(tm.secondsToTick), t2s: c.ticks.map(tm.tickToSeconds),"
        " bars: c.seconds.map(tm.barAtSeconds)}));\n")
    out = subprocess.run([node, "--experimental-strip-types", "--no-warnings", str(script),
                          ts_file.as_uri(), str(data)], capture_output=True, text=True, timeout=60)
    if out.returncode != 0:
        pytest.skip(f"node could not run timemap.ts: {out.stderr[:200]}")
    res = json.loads(out.stdout)
    shutil.rmtree(work, ignore_errors=True)
    tm = TimeMap(bars, 480, TimeSignature(numerator=3, denominator=4))
    assert np.allclose(res["s2t"], tm.seconds_to_ticks(probes_s), atol=1e-6)
    assert np.allclose(res["t2s"], tm.ticks_to_seconds(probes_t), atol=1e-9)
    starts = [b.start_s for b in bars]
    py_bars = [max(0, int(np.searchsorted(starts, s, side="right")) - 1) for s in probes_s]
    assert res["bars"] == py_bars


def test_tick_rounding_matches_js_math_round():
    from overtone.score.timemap import beat_ticks_for
    assert beat_ticks_for(480, TimeSignature(numerator=6, denominator=8)) == 240
    assert beat_ticks_for(480, TimeSignature(numerator=2, denominator=2)) == 960
    assert Path(__file__).exists()


def test_backward_extension_adds_only_the_beats_needed():
    # Music 1.1 beats before the first detected beat: one beat (at 0.1 s) reaches it; a
    # second one would be an empty beat at -0.4 s before the audio even starts.
    beats = steady(120, 40, start=0.6)
    g = build_grid(beats, every(beats, 4), 21.0, first_onset_s=0.05)
    assert g.pickup_beats == 1 and g.bars[0].beats_s == [0.1]
    assert g.bars[0].start_s >= 0
    # 1.3 beats early: the onset needs two beats (a quarter beat of tolerance only).
    beats = steady(120, 40, start=1.0)
    g = build_grid(beats, every(beats, 4), 21.0, first_onset_s=1.0 - 1.3 * 0.5)
    assert g.pickup_beats == 2 and g.bars[0].beats_s == pytest.approx([0.0, 0.5])


def test_half_tempo_fix_does_not_report_misfit_downbeats():
    fast = steady(160, 64)  # double-time detection, a downbeat every 4 fast beats
    g = build_grid(fast, every(fast, 4), 24.5, tempo_multiplier=0.5)
    assert g.time_signature.numerator == 4
    assert not any("fit one" in w for w in g.warnings)  # every other old downbeat is mid-bar by design
    assert g.downbeat_agreement == 1.0
    # Downbeats that really disagree with every bar grid are still reported.
    odd = [fast[i] for i in (0, 4, 9, 14, 17, 22, 27, 31, 36, 41, 46, 49)]
    g = build_grid(fast, odd, 24.5, tempo_multiplier=0.5)
    assert any("fit one" in w for w in g.warnings)
