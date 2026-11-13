"""Section segmentation: DSP, the bar grid, the DP, repetition logic and the fixtures."""

from __future__ import annotations

import json

import numpy as np
import pytest
from conftest import FIXTURES, SYNTH, bar_seconds, boundary_hits, requires_model, run_cli, truth

from overtone_rhythm import audio, dsp
from overtone_rhythm import sections as S

# --------------------------------------------------------------------------- #
# DSP
# --------------------------------------------------------------------------- #


def tone(freq: float, seconds: float = 2.0, amp: float = 0.5, sr: int = 22050) -> np.ndarray:
    t = np.arange(int(seconds * sr)) / sr
    return (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)


@pytest.mark.parametrize("midi", [33, 45, 57, 69, 81, 93])  # A1 .. A6: every octave of the multirate CQT
def test_cqt_peaks_at_the_right_bin_with_a_consistent_level(midi: int) -> None:
    f = 440.0 * 2 ** ((midi - 69) / 12)
    c = np.abs(dsp.cqt(tone(f), 22050, hop=512))
    frame = c.shape[1] // 2
    peak = int(np.argmax(c[:, frame]))
    assert peak == (midi - 24) * 3  # bin 0 = C1 (MIDI 24), 3 bins per semitone
    assert c[peak, frame] == pytest.approx(0.25, rel=0.1)  # amplitude 0.5 -> |C| = A/2 in every octave


def test_chroma_names_the_pitch_class_and_detects_tuning() -> None:
    chroma, tuning = dsp.chroma_from_cqt(np.abs(dsp.cqt(tone(440.0) + tone(659.26), 22050)))
    profile = chroma.mean(axis=1)
    assert set(np.argsort(profile)[-2:].tolist()) == {9, 4}  # A and E
    assert tuning == 0.0
    sharp = 440.0 * 2 ** (0.33 / 12)  # a third of a semitone sharp
    chroma, tuning = dsp.chroma_from_cqt(np.abs(dsp.cqt(tone(sharp), 22050)))
    assert tuning == pytest.approx(1 / 3)
    assert int(np.argmax(chroma.mean(axis=1))) == 9


def test_streamed_load_matches_a_one_shot_resample(tmp_path) -> None:
    """Block-wise reading + streaming soxr must equal reading everything and resampling once
    (same samples, same length, so no time shift), across several block boundaries."""
    import soundfile as sf
    import soxr

    rng = np.random.default_rng(3)
    n = 2 * audio.BLOCK_FRAMES + 12345
    y = (0.2 * rng.standard_normal((n, 2))).astype(np.float32)
    path = tmp_path / "stereo.wav"
    sf.write(path, y, 44100, subtype="FLOAT")
    got = audio.load(path)
    want = soxr.resample(y.mean(axis=1), 44100, 22050, quality="HQ")
    assert got.sr == 22050 and got.source_sr == 44100 and got.channels == 2
    assert got.duration_s == n / 44100 and len(got.samples) == len(want)
    assert np.max(np.abs(got.samples - want)) < 1e-6
    mono = tmp_path / "mono.wav"  # already at the analysis rate: passed through untouched
    sf.write(mono, y[:30000, 0], 22050, subtype="FLOAT")
    assert np.array_equal(audio.load(mono).samples, y[:30000, 0])


def test_degenerate_audio_files_are_rejected(tmp_path) -> None:
    import soundfile as sf

    one = tmp_path / "one.wav"
    sf.write(one, np.array([0.1], dtype=np.float32), 44100)  # 0.02 ms: [0, duration] would be empty
    with pytest.raises(audio.AudioError, match="too short"):
        audio.load(one)
    empty = tmp_path / "empty.wav"
    sf.write(empty, np.zeros(0, dtype=np.float32), 44100)
    with pytest.raises(audio.AudioError):
        audio.load(empty)
    with pytest.raises(audio.AudioError, match="not found"):
        audio.load(tmp_path / "missing.wav")


def test_feature_memory_savers_change_nothing() -> None:
    """``magnitude=True`` CQT and the block-wise mel spectrogram give the same numbers."""
    y = tone(220.0, 3.0) + tone(330.0, 3.0, amp=0.2)
    full = dsp.cqt(y, 22050)
    mag = dsp.cqt(y, 22050, magnitude=True)
    assert mag.dtype == np.float32 and np.allclose(mag, np.abs(full), rtol=1e-6, atol=1e-9)
    n = dsp.n_frames_for(len(y), 512)
    frames = dsp._frames(y, 2048, 512, n)
    window = dsp.scipy.signal.get_window("hann", 2048, fftbins=True)
    power = np.abs(np.fft.rfft(frames * window, axis=1)) ** 2  # the whole spectrogram at once
    ref = dsp.mel_filterbank(22050, 2048) @ power.T
    assert np.allclose(dsp.mel_power(y, 22050), ref, rtol=1e-4, atol=1e-6)


def test_mfcc_and_sync_shapes() -> None:
    y = tone(220.0, 3.0)
    m = dsp.mfcc(y, 22050)
    assert m.shape == (13, 1 + len(y) // 512)
    assert np.isfinite(m).all()
    synced = dsp.sync(m, np.array([0, 10, 10, 50, m.shape[1]]), "mean")  # an empty unit takes one frame
    assert synced.shape == (13, 4) and np.isfinite(synced).all()


# --------------------------------------------------------------------------- #
# Grid
# --------------------------------------------------------------------------- #


def test_grid_bars_follow_downbeats_and_fill_gaps() -> None:
    beats = [0.5 + 0.5 * i for i in range(64)]  # 120 BPM from 0.5 s
    downbeats = beats[0:16:4] + beats[40::4]  # none detected between beats 16 and 40
    grid, notes = S.build_grid(beats, downbeats, duration=33.0)
    assert grid.beats_per_bar == 4
    starts = [grid.bar_time(b) for b in range(grid.n_bars)]
    assert starts[0] == 0.0  # the lead-in belongs to bar 0
    assert starts[1:] == pytest.approx(beats[4:64:4])  # gap filled every 4 beats
    assert grid.virtual_bars == 6 and not notes


def test_grid_pickup_joins_the_first_bar() -> None:
    beats = [0.5 + 0.5 * i for i in range(31)]
    downbeats = beats[1::3]  # waltz with a one-beat pickup
    grid, _ = S.build_grid(beats, downbeats, duration=16.0)
    assert grid.beats_per_bar == 3
    assert grid.bar_time(1) == pytest.approx(beats[4])  # bar 0 = lead-in + pickup + first full bar


def test_grid_without_beats_or_downbeats() -> None:
    grid, notes = S.build_grid([], [], duration=20.0)
    assert any("pseudo-beat" in n for n in notes) and grid.n_bars >= 9
    grid, notes = S.build_grid([0.5 + 0.5 * i for i in range(30)], [], duration=16.0)
    assert grid.beats_per_bar == 4 and any("fewer than two downbeats" in n for n in notes)


# --------------------------------------------------------------------------- #
# DP, novelty, repetition
# --------------------------------------------------------------------------- #


def blocks(pattern: list[tuple[int, int]], dim: int = 6) -> np.ndarray:
    """Bar embedding with one orthonormal direction per type: [(type, n_bars), ...]."""
    rows = [np.eye(dim)[t] for t, n in pattern for _ in range(n)]
    return np.asarray(rows, dtype=float)


def test_dp_finds_type_changes_and_ignores_short_blips() -> None:
    e = blocks([(0, 4), (1, 8), (2, 8), (1, 8), (3, 2)])
    assert S.segment_bars([e, e]) == [0, 4, 12, 20, 28]
    noisy = e.copy()
    noisy[6] = np.eye(6)[5]  # one odd bar inside the first 8-bar section is not a section
    assert S.segment_bars([noisy]) == [0, 4, 12, 20, 28]


def test_dp_novelty_separates_back_to_back_copies() -> None:
    e = blocks([(0, 16), (1, 3)])
    assert S.segment_bars([e]) == [0, 16]
    nov = np.zeros(19)
    nov[8] = 1.0
    assert S.segment_bars([e], nov) == [0, 8, 16]


def copy_recurrence(n: int, period: int, start: int = 0, length: int | None = None) -> np.ndarray:
    """Recurrence linking unit i to i + period for units in [start, start + length)."""
    r = np.zeros((n, n), dtype=bool)
    length = period if length is None else length
    for i in range(start, start + length):
        if i + period < n:
            r[i, i + period] = r[i + period, i] = True
    return r


def test_structure_novelty_peaks_between_copies() -> None:
    r = copy_recurrence(60, 24, start=2)  # units 2..25 repeat as 26..49
    nov = S.structure_novelty(r.astype(float), smooth_time=1.5)
    assert nov.shape == (60,) and nov.max() <= 1.0
    peak = int(np.argmax(nov[10:40])) + 10
    assert abs(peak - 26) <= 1


def test_bar_novelty_is_judged_locally() -> None:
    grid = even_grid(64)
    units = np.zeros(256)
    units[4 * 8] = 1.0  # a strong boundary early on
    units[4 * 40] = 0.3  # a weaker one far away: still a clear local peak
    units[4 * 60] = 0.05  # noise in a quiet neighbourhood is not amplified past the floor
    bn = S.bar_novelty(units, grid, offset=0)
    assert bn[8] == 1.0 and bn[40] == pytest.approx(1.0) and bn[60] == pytest.approx(0.2)
    assert bn[0] == 0.0 and bn.max() <= 1.0


def test_long_inputs_thin_beats_but_keep_every_downbeat(monkeypatch) -> None:
    monkeypatch.setattr(S, "MAX_UNITS", 100)
    beats = [0.25 + 0.25 * i for i in range(400)]  # 240 BPM for 100 s: 400 beats
    downbeats = beats[2::4]
    grid, notes = S.build_grid(beats, downbeats, duration=100.5)
    # Strict bound: at most MAX_UNITS beats plus the lead-in unit (the old thinning kept every
    # 4th beat *plus* every downbeat off that phase, here 200 units for a budget of 100).
    assert grid.n_units <= 100 + 1 and any("long input" in n for n in notes)
    bar_times = {grid.bar_time(b) for b in range(1, grid.n_bars)}
    assert set(downbeats[1:]) <= bar_times  # bar lines are still the detected downbeats
    assert grid.beats_per_bar == 1  # 100 bars fit only with one unit per bar


def test_thin_beats_is_bounded_and_bar_aligned() -> None:
    b = np.arange(1, 2001) * 0.5  # 2000 beats, 4/4 with a 1-beat pickup: downbeats at 1, 5, 9 ...
    downbeats = b[1::4].tolist()
    kept, note = S.thin_beats(b, downbeats, 1200)
    assert len(kept) <= 1200 and note and "every 2 beats within each bar" in note
    assert set(downbeats) <= set(kept.tolist())
    # Inside every bar the same beats survive (1 and 3), so bars stay equal in units.
    idx = np.searchsorted(b, kept)
    assert set(((idx - 1) % 4).tolist()) == {0, 2}
    # Under budget: untouched.
    same, note = S.thin_beats(b[:100], downbeats, 1200)
    assert note is None and np.array_equal(same, b[:100])


def test_thin_beats_without_downbeats_and_with_too_many_bars() -> None:
    b = np.arange(1, 3001) * 0.5
    kept, note = S.thin_beats(b, [], 1000)
    assert len(kept) <= 1000 and "without downbeats" in note
    kept, note = S.thin_beats(b, b.tolist(), 1000)  # every beat a downbeat: 3000 one-beat bars
    assert len(kept) <= 1000 and "very long input" in note and set(kept.tolist()) <= set(b.tolist())
    grid, notes = S.build_grid(b.tolist(), b[::3].tolist(), duration=1501.0)  # 1000 bars: fits as bars
    assert grid.n_units <= S.MAX_UNITS + 1


def test_grid_and_sections_for_input_shorter_than_one_pseudo_beat() -> None:
    """No beats and under 0.52 s used to crash with an IndexError (an empty pseudo-beat grid)."""
    grid, notes = S.build_grid([], [], duration=0.3)
    assert grid.n_units == 1 and grid.n_bars == 1 and any("pseudo-beat" in n for n in notes)
    for seconds in (0.3, 0.01):
        y = (0.1 * np.random.default_rng(0).standard_normal(int(seconds * 22050))).astype(np.float32)
        res = S.analyze(y, seconds, [], [])
        assert [(s.start, s.end, s.label) for s in res.spans] == [(0.0, seconds, "A")]
        assert not S.contract_problems(res.spans, seconds)
    # A downbeat but no usable beat (it sits inside the first feature frame).
    res = S.analyze(np.zeros(4410, dtype=np.float32), 0.2, [0.01], [0.01])
    assert [(s.start, s.end) for s in res.spans] == [(0.0, 0.2)]


def test_contract_problems_are_reported() -> None:
    good = [S.Span(0.0, 10.0, "A"), S.Span(10.0, 20.5, "B")]
    assert S.contract_problems(good, 20.5) == []
    assert S.contract_problems([], 20.5) == ["no sections"]
    bad = [S.Span(0.5, 10.0, "A"), S.Span(10.1, 10.1, ""), S.Span(10.1, 20.0, "B")]
    problems = S.contract_problems(bad, 20.5)
    assert any("starts at 0.5" in p for p in problems) and any("ends at 20.0" in p for p in problems)
    assert any("gap or overlap" in p for p in problems) and any("empty section" in p for p in problems)
    assert any("without a label" in p for p in problems)


def even_grid(n_bars: int, beats_per_bar: int = 4) -> S.Grid:
    n_units = n_bars * beats_per_bar
    bounds = np.arange(n_units + 1) * 0.5
    return S.Grid(unit_bounds=bounds, bar_starts=np.arange(n_bars) * beats_per_bar, virtual_bars=0,
                  beats_per_bar=beats_per_bar)


def test_split_and_label_repeats() -> None:
    grid = even_grid(24)
    r = copy_recurrence(96, 32, start=0, length=32)  # bars 0-7 == bars 8-15
    parts, splits = S.split_repeats([(0, 16), (16, 24)], r, grid)
    assert parts == [(0, 8), (8, 16), (16, 24)] and splits == 1
    groups = S.label_sections(parts, r, grid)
    assert groups[0] == groups[1] != groups[2]
    spans = S.to_spans(parts, groups, grid)
    assert [s.label for s in spans] == ["A", "A", "B"]
    assert spans[0].start == 0.0 and spans[-1].end == 48.0
    assert all(a.end == b.start for a, b in zip(spans, spans[1:]))


def _repeat_share_reference(r: np.ndarray, grid: S.Grid, a: int, b: int, length: int) -> float:
    """The original beat-by-beat loop, kept as the specification of repeat_share."""
    hits = total = 0
    n = r.shape[0]
    for k in range(length):
        if a + k >= grid.n_bars or b + k >= grid.n_bars:
            break
        lo, hi = grid.bar_units(a + k)
        lo2, hi2 = grid.bar_units(b + k)
        for off in range(min(hi - lo, hi2 - lo2)):
            u, v = lo + off, lo2 + off
            if u >= n or v >= n:
                continue
            total += 1
            hits += bool(r[u, max(v - 1, 0):min(v + 2, n)].any())
    return hits / total if total else 0.0


def test_vectorised_repeat_share_matches_the_beat_loop() -> None:
    rng = np.random.default_rng(7)
    for trial in range(20):
        bar_lengths = rng.integers(1, 7, size=int(rng.integers(4, 30)))  # irregular bars
        starts = np.concatenate([[0], np.cumsum(bar_lengths)[:-1]])
        n_units = int(bar_lengths.sum())
        grid = S.Grid(unit_bounds=np.arange(n_units + 1) * 0.5, bar_starts=starts, virtual_bars=0, beats_per_bar=4)
        r = rng.random((n_units, n_units)) < 0.15
        r = r | r.T
        near = S.near_links(r)
        for _ in range(30):
            a, b = (int(x) for x in rng.integers(0, grid.n_bars, size=2))
            length = int(rng.integers(0, grid.n_bars + 2))
            want = _repeat_share_reference(r, grid, a, b, length)
            assert S.repeat_share(r, grid, a, b, length, near) == pytest.approx(want, abs=1e-12)
            assert S.repeat_share(r, grid, a, b, length) == pytest.approx(want, abs=1e-12)


def test_length_prior_prefers_phrases() -> None:
    assert S.length_cost(8, edge=False) < S.length_cost(4, edge=False) < S.length_cost(6, edge=False)
    assert S.length_cost(2, edge=True) < S.length_cost(2, edge=False)
    assert S.length_cost(64, edge=False) > S.length_cost(32, edge=False)


def test_short_or_silent_input_is_one_section() -> None:
    res = S.analyze(np.zeros(22050 * 3, dtype=np.float32), 3.0, [0.5, 1.0, 1.5], [0.5])
    assert [(s.start, s.end, s.label) for s in res.spans] == [(0.0, 3.0, "A")]
    beats = [0.5 * i for i in range(1, 60)]
    res = S.analyze(np.zeros(22050 * 30, dtype=np.float32), 30.0, beats, beats[::4])
    assert [(s.start, s.end) for s in res.spans] == [(0.0, 30.0)]


# --------------------------------------------------------------------------- #
# Fixtures
# --------------------------------------------------------------------------- #


def check_fixture_sections(name: str, spans: list[dict]) -> None:
    t = truth(name)
    duration = t["duration_s"]
    assert spans[0]["start"] == 0.0 and spans[-1]["end"] == pytest.approx(duration, abs=1e-4)
    assert all(a["end"] == b["start"] for a, b in zip(spans, spans[1:]))
    est = [s["start"] for s in spans[1:]]
    ref = [s["start"] for s in t["sections"][1:]]
    rec, prec = boundary_hits(est, ref, bar_seconds(t) * 1.01)
    print(f"{name}: {[(s['label'], s['start']) for s in spans]} -> {rec}/{len(ref)} truth boundaries found, "
          f"{prec}/{len(est)} estimated boundaries correct")
    assert rec >= 2 / 3 * len(ref) and prec >= 2 / 3 * max(len(est), 1)  # "most" within ±1 bar

    def label_at(time: float) -> str:
        return next(s["label"] for s in spans if s["start"] <= time < s["end"])

    # Repeated sections share a label; different sections do not.
    mids = {(sec["label"], i): label_at((sec["start"] + sec["end"]) / 2) for i, sec in enumerate(t["sections"])}
    for (lab_a, i), est_a in mids.items():
        for (lab_b, j), est_b in mids.items():
            if i < j:
                assert (est_a == est_b) == (lab_a == lab_b), (t["sections"][i], t["sections"][j])


@pytest.mark.parametrize("name", SYNTH)
def test_fixture_sections_with_true_beats(name: str) -> None:
    t = truth(name)
    sound = audio.load(FIXTURES / name / "mix.flac")
    res = S.analyze(sound.samples, sound.duration_s, t["beats"], t["downbeats"])
    check_fixture_sections(name, [{"start": s.start, "end": s.end, "label": s.label} for s in res.spans])


@requires_model
@pytest.mark.parametrize("name", SYNTH)
def test_fixture_sections_end_to_end(name: str, beats_output, tmp_path) -> None:
    beats_json = beats_output(name)["_path"]
    code, events, err = run_cli("sections", "--out", str(tmp_path), "--input", str(FIXTURES / name / "mix.flac"),
                                "--beats", beats_json)
    assert code == 0, err[-2000:]
    doc = json.loads((tmp_path / "sections.json").read_text())
    assert set(doc) == {"tool", "sections"} and doc["tool"]["model"] == "Laplacian segmentation"
    assert all(set(s) == {"start", "end", "label"} for s in doc["sections"])
    # Boundaries must sit on detected downbeats (or at 0 / the end).
    downbeats = set(json.loads(open(beats_json).read())["downbeats"])
    assert all(s["start"] in downbeats for s in doc["sections"][1:])
    check_fixture_sections(name, doc["sections"])
