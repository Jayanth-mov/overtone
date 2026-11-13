"""Beat and downbeat tracking: postprocessing units and the synthetic ground-truth fixtures."""

from __future__ import annotations

from collections import Counter

import mir_eval
import numpy as np
import pytest
from conftest import SYNTH, requires_model, truth

from overtone_rhythm import beats as B

# --------------------------------------------------------------------------- #
# Postprocessing on synthetic activations (no model needed)
# --------------------------------------------------------------------------- #


def bumps(n: int, centres: list[float], height: float = 6.0, width: float = 1.2, floor: float = -8.0) -> np.ndarray:
    """Logit curve with Gaussian-shaped peaks at fractional frame positions."""
    t = np.arange(n, dtype=float)
    x = np.full(n, floor)
    for c in centres:
        x = np.maximum(x, floor + (height - floor) * np.exp(-0.5 * ((t - c) / width) ** 2))
    return x


def test_peaks_are_refined_below_the_frame_grid() -> None:
    centres = [20.0, 51.3, 82.6, 113.9, 145.45]
    found = B.pick_peaks(bumps(200, centres))
    assert len(found) == len(centres)
    assert np.max(np.abs(found - centres)) < 0.15  # frames; unrefined peaks would be off by up to 0.5
    plain = B.pick_peaks(bumps(200, centres), refine=False)
    assert np.allclose(plain, np.round(centres))


def test_peaks_below_threshold_and_near_duplicates() -> None:
    x = bumps(120, [30.0, 80.0])
    x[60] = -0.5  # a local maximum with probability < 0.5 is not a beat
    assert len(B.pick_peaks(x)) == 2
    plateau = np.full(50, -5.0)
    plateau[20:22] = 3.0  # two equal adjacent maxima are one peak, at their mean
    assert np.allclose(B.pick_peaks(plateau), [20.5])
    assert len(B.pick_peaks(np.full(10, -3.0))) == 0
    assert len(B.pick_peaks(np.zeros(0))) == 0


def grid_logits(n_beats: int, period: float, meter: int, first: float = 25.0):
    centres = [first + i * period for i in range(n_beats)]
    beat = bumps(int(first + n_beats * period + 50), centres)
    down = bumps(len(beat), centres[::meter])
    return beat, down, centres


def test_track_downbeats_are_beats_and_meter_is_kept() -> None:
    beat, down, centres = grid_logits(40, 23.8, 3)
    tr = B.track(beat, down, duration_s=len(beat) / B.FPS)
    assert len(tr.beats) == 40
    assert np.all(np.diff(tr.beats) > 0)
    assert set(tr.downbeats.tolist()) <= set(tr.beats.tolist())  # exact subset
    assert tr.beats_per_bar() == (3, 1.0)
    assert np.allclose(tr.beats, np.round(np.asarray(centres) / B.FPS, 4), atol=0.004)
    assert tr.tempo_bpm() == pytest.approx(60 * B.FPS / 23.8, rel=0.005)


def test_one_beat_bars_keep_the_stronger_downbeat() -> None:
    beat, _, centres = grid_logits(12, 25.0, 4)
    down = bumps(len(beat), [centres[0], centres[4], centres[5], centres[8]], height=2.0)
    down = np.maximum(down, bumps(len(beat), [centres[4]], height=5.0))  # beat 4 is the strong one
    tr = B.track(beat, down, duration_s=len(beat) / B.FPS)
    assert tr.downbeat_index.tolist() == [0, 4, 8]
    assert tr.merged_downbeats == 1


def test_orphan_downbeats_are_dropped_and_times_stay_in_range() -> None:
    beat, _, centres = grid_logits(8, 25.0, 4)
    down = bumps(len(beat) + 200, [centres[0], len(beat) + 150.0])  # second one far after the last beat
    tr = B.track(np.concatenate([beat, np.full(200, -8.0)]), down, duration_s=(len(beat) + 200) / B.FPS)
    assert tr.downbeat_index.tolist() == [0]
    assert tr.orphan_downbeats == 1
    assert tr.beats.min() >= 0 and tr.beats.max() <= (len(beat) + 200) / B.FPS


def test_no_beats() -> None:
    tr = B.track(np.full(500, -6.0), np.full(500, -6.0), duration_s=10.0)
    assert len(tr.beats) == 0 and len(tr.downbeats) == 0
    assert tr.tempo_bpm() is None
    assert "No beats" in B.summary(tr, 10.0)


def test_device_choice() -> None:
    assert B.choose_device("cpu") == ("cpu", None)
    dev, note = B.choose_device("auto")
    assert dev in ("cpu", "mps") and note is None
    dev, note = B.choose_device("mps")
    assert dev in ("cpu", "mps") and (dev == "mps") == (note is None)


# --------------------------------------------------------------------------- #
# Synthetic fixtures through the real CLI (Beat This! final0)
# --------------------------------------------------------------------------- #


@requires_model
@pytest.mark.parametrize("name", SYNTH)
def test_fixture_beats_and_downbeats(name: str, beats_output) -> None:
    t = truth(name)
    out = beats_output(name)
    est_b, est_d = np.asarray(out["beats"]), np.asarray(out["downbeats"])
    ref_b, ref_d = np.asarray(t["beats"]), np.asarray(t["downbeats"])
    f_beat = mir_eval.beat.f_measure(ref_b, est_b, f_measure_threshold=0.07)
    f_down = mir_eval.beat.f_measure(ref_d, est_d, f_measure_threshold=0.07)
    print(f"{name}: beat F {f_beat:.3f} ({len(est_b)}/{len(ref_b)}), downbeat F {f_down:.3f} "
          f"({len(est_d)}/{len(ref_d)})")
    assert f_beat >= 0.9
    assert f_down >= 0.8
    assert set(est_d.tolist()) <= set(est_b.tolist())


@requires_model
@pytest.mark.parametrize("name", SYNTH)
def test_fixture_tempo_within_two_percent(name: str, beats_output) -> None:
    t = truth(name)
    est = np.asarray(beats_output(name)["beats"])
    median_bpm = 60.0 / np.median(np.diff(est))  # what the score builder displays
    fit_bpm = 60.0 / np.polyfit(np.arange(len(est)), est, 1)[0]  # least-squares beat period
    print(f"{name}: tempo median {median_bpm:.2f} / fit {fit_bpm:.2f} vs {t['tempo_bpm']}")
    assert median_bpm == pytest.approx(t["tempo_bpm"], rel=0.02)
    assert fit_bpm == pytest.approx(t["tempo_bpm"], rel=0.02)


@requires_model
@pytest.mark.parametrize("name", SYNTH)
def test_fixture_meter(name: str, beats_output) -> None:
    out = beats_output(name)
    index = {b: i for i, b in enumerate(out["beats"])}
    gaps = Counter(np.diff([index[d] for d in out["downbeats"]]).tolist())
    meter = gaps.most_common(1)[0][0]
    assert meter == truth(name)["time_signature"]["numerator"]  # 4 for the pop song, 3 for the waltz
    assert gaps[meter] / sum(gaps.values()) >= 0.9


@requires_model
def test_beats_file_matches_the_contract(beats_output) -> None:
    out = dict(beats_output("synth_waltz"))
    out.pop("_path")
    assert set(out) == {"tool", "beats", "downbeats"}
    assert set(out["tool"]) == {"name", "version", "model", "device", "elapsed_s"}
    assert out["tool"]["name"] == "rhythm" and out["tool"]["model"] == "Beat This! final0"
    assert out["tool"]["device"] in ("mps", "cpu") and out["tool"]["elapsed_s"] > 0
    assert all(isinstance(x, float) for x in out["beats"] + out["downbeats"])
    assert out["beats"] == sorted(out["beats"]) and len(set(out["beats"])) == len(out["beats"])
