"""Note segmentation on synthetic F0 contours: vibrato, slides, consonants, octave errors..."""

from __future__ import annotations

import numpy as np
import pytest
from conftest import HOP, Contour

from overtone_vocals.segment import (
    SegmenterConfig,
    fix_octave_jumps,
    hz_to_midi,
    onset_candidates,
    segment_notes,
    voicing_mask,
)


def run(c: Contour, **cfg):
    hz, conf, loud = c.arrays()
    return segment_notes(hz, conf, loud, HOP, cfg=SegmenterConfig(**cfg) if cfg else None).notes


def midis(notes) -> list[int]:
    return [n.midi for n in notes]


def frame_start(index: int) -> float:
    """Start time of a note whose first frame is ``index`` (frames stand for [t - hop/2, t + hop/2))."""
    return (index - 0.5) * HOP


def test_separate_notes_with_rests(contour):
    c = contour.silence(0.192).note(60, 0.304).silence(0.08).note(64, 0.304).silence(0.08).note(67, 0.496)
    c.silence(0.2)
    notes = run(c)
    assert midis(notes) == [60, 64, 67]
    assert [n.start for n in notes] == pytest.approx([frame_start(12), frame_start(36), frame_start(60)], abs=1e-9)
    assert [n.end for n in notes] == pytest.approx([frame_start(31), frame_start(55), frame_start(91)], abs=1e-9)
    assert all(abs(n.pitch - n.midi) < 0.05 for n in notes)
    assert all(0.0 < n.confidence <= 1.0 for n in notes)


@pytest.mark.parametrize("cents,rate", [(30, 5.5), (60, 5.5), (100, 5.0), (120, 6.5)])
def test_vibrato_stays_one_note(contour, cents, rate):
    c = contour.silence(0.2).note(62, 1.6, vibrato_cents=cents, vibrato_hz=rate).silence(0.2)
    notes = run(c)
    assert len(notes) == 1
    assert notes[0].midi == 62
    assert abs(notes[0].pitch - 62) < 0.15  # the median sits on the vibrato's centre
    assert notes[0].duration == pytest.approx(1.6, abs=2 * HOP)


def test_legato_steps_are_split(contour):
    # Scale steps sung legato with short glides and no gaps or level dips.
    c = contour.silence(0.2).note(60, 0.25)
    for prev, m in [(60, 62), (62, 64), (64, 65), (65, 67)]:
        c.note(m, 0.25, glide_from=prev, glide_s=0.04)
    c.silence(0.2)
    notes = run(c)
    assert midis(notes) == [60, 62, 64, 65, 67]
    # boundaries land within the glides (40 ms) or right next to them
    for k, n in enumerate(notes[1:], start=1):
        assert n.start == pytest.approx(0.2 + 0.25 * k, abs=0.05)


def test_fast_notes_are_resolved(contour):
    # 16th notes at 120 bpm: 125 ms each, a third apart.
    c = contour.silence(0.2)
    for m in [60, 64, 60, 64, 67, 64]:
        c.note(m, 0.125)
    c.silence(0.2)
    assert midis(run(c)) == [60, 64, 60, 64, 67, 64]


def test_scoop_into_a_note_is_not_a_note(contour):
    c = contour.silence(0.2).note(64, 0.6, glide_from=62.0, glide_s=0.12).silence(0.2)
    notes = run(c)
    assert midis(notes) == [64]
    assert notes[0].start == pytest.approx(frame_start(12), abs=1e-9)  # the scoop is the onset


def test_slide_between_notes_gives_two_notes(contour):
    c = contour.silence(0.2).note(60, 0.4).note(67, 0.5, glide_from=60, glide_s=0.15).silence(0.2)
    notes = run(c)
    assert midis(notes) == [60, 67]
    assert 0.55 <= notes[1].start <= 0.72


def test_consonant_gap_splits_same_pitch(contour):
    # "la la": an unvoiced consonant (80 ms, level down) between two notes on one pitch.
    c = contour.silence(0.2).note(65, 0.3).silence(0.08, loud=-45).note(65, 0.3).silence(0.2)
    notes = run(c)
    assert midis(notes) == [65, 65]


def test_tracker_dropout_is_bridged(contour):
    # A 32 ms confidence dropout inside a held vowel, with the level unchanged.
    c = contour.silence(0.2).note(65, 0.4)
    c.hz += [440.0 * 2 ** ((65 - 69) / 12)] * 2
    c.conf += [0.1, 0.1]
    c.loud += [-20.0, -20.0]
    c.note(65, 0.4).silence(0.2)
    notes = run(c)
    assert midis(notes) == [65]
    assert notes[0].duration == pytest.approx(0.832, abs=2 * HOP)


def test_reattack_at_same_pitch_splits(contour):
    # Two syllables on one pitch with a voiced consonant: a 15 dB dip, then a fast rise.
    def level(t):
        lv = np.full(t.shape, -20.0)
        lv[(t >= 0.35) & (t < 0.42)] = -35.0
        lv[(t >= 0.42) & (t < 0.45)] = -27.0
        return lv

    c = contour.silence(0.2).note(67, 0.8, level=level).silence(0.2)
    notes = run(c)
    assert midis(notes) == [67, 67]
    assert notes[1].start == pytest.approx(0.2 + 0.42, abs=2 * HOP)


def test_tremolo_does_not_split(contour):
    c = contour.silence(0.2).note(67, 1.2, level=lambda t: -22.0 + 4.0 * np.sin(2 * np.pi * 5.0 * t)).silence(0.2)
    assert midis(run(c)) == [67]


def test_onset_moves_to_level_valley_before_pitch_change(contour):
    # The old pitch rings on 48 ms into the new note; the level dips at the real onset.
    def level_a(t):
        lv = np.full(t.shape, -20.0)
        lv[t >= 0.40 - 0.064] = -30.0  # release of the first syllable
        return lv

    def level_b(t):
        lv = np.full(t.shape, -20.0)
        lv[t < 0.032] = -24.0
        return lv

    c = contour.silence(0.2).note(60, 0.40 + 0.048, level=level_a).note(64, 0.5, level=level_b).silence(0.2)
    notes = run(c)
    assert midis(notes) == [60, 64]
    # The pitch changes at 0.648 s; the new syllable started at about 0.6 s.
    assert notes[1].start == pytest.approx(0.6, abs=0.035)


def test_octave_glitch_inside_note_is_folded(contour):
    c = contour.silence(0.2).note(57, 0.3).note(69, 0.05).note(57, 0.3).silence(0.2)
    notes = run(c)
    assert midis(notes) == [57]


def test_isolated_short_octave_error_note_is_folded(contour):
    c = contour.silence(0.2).note(62, 0.4).silence(0.06, loud=-45).note(76, 0.25).silence(0.06, loud=-45)
    c.note(65, 0.4).silence(0.2)
    notes = run(c)
    assert midis(notes) == [62, 64, 65]


def test_real_octave_leap_is_kept(contour):
    # "Some-where over the rainbow": a long note an octave up is a real leap.
    c = contour.silence(0.2).note(60, 0.6).silence(0.05, loud=-40).note(72, 0.9).silence(0.05, loud=-40)
    c.note(71, 0.3).silence(0.2)
    assert midis(run(c)) == [60, 72, 71]


def test_quiet_bleed_is_not_sung(contour):
    # A loud phrase, then a pitched but 40 dB quieter instrument bleeding through.
    c = contour.silence(0.2).note(64, 0.8, loud=-18).silence(0.3).note(50, 1.0, loud=-60, conf=0.8).silence(0.2)
    notes = run(c)
    assert midis(notes) == [64]


def test_short_blips_are_dropped(contour):
    c = contour.silence(0.3).note(70, 0.032).silence(0.3).note(60, 0.4).silence(0.2)
    assert midis(run(c)) == [60]


def test_release_tail_is_trimmed(contour):
    # A held note whose sound decays for 300 ms after the singer stops.
    def level(t):
        lv = np.full(t.shape, -20.0)
        tail = t >= 0.5
        lv[tail] = -20.0 - 40.0 * (t[tail] - 0.5)
        return lv

    c = contour.silence(0.2).note(62, 0.8, level=level).silence(0.2)
    notes = run(c)
    assert len(notes) == 1
    assert notes[0].end < 0.2 + 0.5 + 0.2  # cut well before the end of the audible tail
    assert notes[0].end > 0.2 + 0.5


def test_empty_and_unvoiced_inputs(contour):
    assert segment_notes(np.zeros(0), np.zeros(0), np.zeros(0), HOP).notes == []
    c = contour.silence(1.0)
    assert run(c) == []


def test_mismatched_lengths_raise():
    with pytest.raises(ValueError):
        segment_notes(np.ones(3), np.ones(4), np.ones(3), HOP)
    with pytest.raises(ValueError):
        segment_notes(np.ones(3), np.ones(3), np.ones(3), 0.0)


def test_nan_inputs_are_tolerated(contour):
    c = contour.silence(0.2).note(60, 0.5).silence(0.2)
    hz, conf, loud = c.arrays()
    hz[20] = np.nan  # no pitch for two frames: bridged, the level does not dip
    conf[21] = np.nan
    assert midis(segment_notes(hz, conf, loud, HOP).notes) == [60]
    loud[22] = -np.inf  # a frame of digital silence is a real gap
    assert midis(segment_notes(hz, conf, loud, HOP).notes) == [60, 60]


def test_times_are_monotonic_and_non_overlapping(contour):
    c = contour.silence(0.1)
    rng = np.random.default_rng(1)
    for _ in range(30):
        c.note(float(rng.integers(55, 75)), float(rng.uniform(0.1, 0.6)), vibrato_cents=float(rng.uniform(0, 60)))
        if rng.random() < 0.4:
            c.silence(float(rng.uniform(0.05, 0.3)), loud=-50)
    notes = run(c)
    assert notes
    for a, b in zip(notes, notes[1:]):
        assert a.start < a.end <= b.start + 1e-9


def test_voicing_mask_hysteresis():
    n = 40
    midi = np.full(n, 60.0)
    conf = np.full(n, 0.0)
    conf[10:30] = 0.4  # moderate confidence...
    conf[15:20] = 0.9  # ...around a confident core
    loud = np.full(n, -20.0)
    mask = voicing_mask(midi, conf, loud, HOP, SegmenterConfig())
    assert mask[10:30].all() and not mask[:10].any() and not mask[30:].any()
    # without a confident core the weak frames are not voice
    conf[15:20] = 0.4
    assert not voicing_mask(midi, conf, loud, HOP, SegmenterConfig()).any()


def test_fix_octave_jumps_frame_level():
    m = np.full(50, 60.0)
    m[20:24] = 72.0
    voiced = np.ones(50, dtype=bool)
    out = fix_octave_jumps(m, voiced, HOP, SegmenterConfig())
    assert np.allclose(out, 60.0)


def test_onset_candidates_attack_point():
    loud = np.array([-20, -20, -22, -30, -50, -50, -49, -40, -25, -20, -19, -19, -20], dtype=float)
    on = onset_candidates(loud, HOP, SegmenterConfig())
    assert len(on.index) == 1
    assert on.valley[0] == 5  # the last frame of the flat floor
    assert on.index[0] == 8  # the first frame within 12 dB of the peak (-19 dB) is -25 dB
    assert on.rise[0] == pytest.approx(31.0)


def test_hz_to_midi():
    assert hz_to_midi(np.array([440.0]))[0] == pytest.approx(69.0)
    assert np.isnan(hz_to_midi(np.array([0.0]))[0])


def test_short_consonant_gap_with_level_dip_is_not_merged(contour):
    # "game | I": the level bottoms out in the last voiced frame of the first syllable, a 32 ms
    # unvoiced consonant follows, and the next syllable starts on the same pitch.  The attack
    # (first gap frame) lies two frames before the second note; the notes must stay apart.
    def fade_out(t):
        lv = np.full(t.shape, -20.0)
        lv[-1] = -34.0
        return lv

    c = contour.silence(0.2).note(54, 0.4, level=fade_out).silence(0.016, loud=-28).silence(0.016, loud=-24)
    c.note(54, 0.4).silence(0.2)
    assert midis(run(c)) == [54, 54]


def test_stem_with_only_bleed_has_no_notes(contour):
    # An instrumental song: the separated "vocals" hold a pitched instrument 55 dB down.
    c = contour.silence(0.2).note(57, 1.0, loud=-56, conf=0.9).note(60, 1.0, loud=-55, conf=0.9).silence(0.2)
    assert run(c) == []


# --------------------------------------------------------------------------- slides (review fixes)


@pytest.mark.parametrize("target,slide_s", [(65, 0.25), (65, 0.35), (65, 0.5), (67, 0.25), (67, 0.4)])
def test_slow_portamento_between_notes_gives_two_notes(contour, target, slide_s):
    # A slide of 250-500 ms reaches the pitch DP as a staircase of short pieces; none of
    # them is a note.  The second note starts where the slide does (it begins at 0.7 s).
    c = contour.silence(0.2).note(60, 0.5).note(target, 0.6 + slide_s, glide_from=60, glide_s=slide_s).silence(0.2)
    notes = run(c)
    assert midis(notes) == [60, target]
    assert 0.68 <= notes[1].start <= 0.8
    assert notes[1].pitch == pytest.approx(target, abs=0.1)


@pytest.mark.parametrize("step_s,interval", [(0.12, 2), (0.16, 2), (0.16, 1), (0.2, 2), (0.3, 1)])
def test_fast_legato_scale_keeps_every_note(contour, step_s, interval):
    # Each note glides in (50 ms at most) and then holds its pitch: a staircase of real
    # notes, which a straight line fits loosely but which must not be taken for one slide.
    c = contour.silence(0.2).note(60, step_s)
    expected = [60]
    for k in range(1, 6):
        m = 60 + interval * k
        c.note(m, step_s, glide_from=m - interval, glide_s=min(0.05, step_s / 3))
        expected.append(m)
    c.silence(0.2)
    assert midis(run(c)) == expected


def test_short_wobbly_note_between_glides_is_kept(contour):
    # Real singing (Feel, 114.9 s): a held C#3, a quick glide down to a short B2 that
    # wobbles by +-0.35 semitones for 130 ms, and on down to A2.  Not a portamento.
    c = contour.silence(0.2).note(49, 0.4)
    walk = [48.7, 48.2, 47.6, 47.0, 46.8, 46.7, 46.8, 47.0, 47.2, 47.4, 47.2, 46.8, 46.2, 45.6, 45.2]
    c.hz += [440.0 * 2 ** ((m - 69) / 12) for m in walk]
    c.conf += [0.9] * len(walk)
    c.loud += [-20.0] * len(walk)
    c.note(45, 0.5).silence(0.2)
    assert midis(run(c)) == [49, 47, 45]


def test_keeps_sliding_tells_slides_from_short_notes():
    from overtone_vocals.segment import _keeps_sliding

    cfg = SegmenterConfig()
    assert _keeps_sliding(np.linspace(61.0, 64.0, 10), HOP, cfg)  # a straight slide
    assert not _keeps_sliding(np.array([60.0, 61.0, 62.0] + [62.0] * 7), HOP, cfg)  # glide in, then hold
    wobble = 47.0 + 0.35 * np.sin(np.arange(12) * 2 * np.pi * 5.5 * HOP)
    assert not _keeps_sliding(np.concatenate([[48.5, 48.0], wobble, [46.0, 45.5]]), HOP, cfg)
    assert not _keeps_sliding(np.full(8, 60.0), HOP, cfg)  # no travel at all


# --------------------------------------------------------------------------- release vs decrescendo


def test_decrescendo_is_not_cut(contour):
    # A held note fading by 20 dB over 2 s is still being sung to its end.
    c = contour.silence(0.2).note(64, 2.0, level=lambda t: -20.0 - 10.0 * t).silence(0.2)
    notes = run(c)
    assert midis(notes) == [64]
    assert notes[0].end == pytest.approx(0.2 + 2.0, abs=2 * HOP)


def test_decrescendo_ending_in_a_release_is_cut_at_the_release(contour):
    # A slow fade for 1.2 s, then the singer stops: the reverb decays at 50 dB/s with the pitch.
    def level(t):
        return np.where(t < 1.2, -20.0 - 10.0 * t, -32.0 - 50.0 * (t - 1.2))

    c = contour.silence(0.2).note(64, 1.6, level=level).silence(0.2)
    notes = run(c)
    assert midis(notes) == [64]
    assert notes[0].end == pytest.approx(0.2 + 1.2, abs=0.05)
