"""Part-specific clean-up rules on hand-made note lists."""

from __future__ import annotations

import numpy as np
import pytest

from overtone_notes import postprocess as pp
from overtone_notes.audio import LevelTrack, level_track
from overtone_notes.basicpitch import Posteriorgram
from overtone_notes.postprocess import Note


def N(start, end, midi, amp=0.7, onset=0.9, has_onset=True, vel=80):  # noqa: N802 - test shorthand
    return Note(start=start, end=end, midi=midi, velocity=vel, amplitude=amp, onset_strength=onset,
                has_onset=has_onset)


def overlaps(notes):
    s = sorted(notes, key=lambda n: n.start)
    return any(a.end > b.start + 1e-9 for a, b in zip(s, s[1:]))


# ------------------------------------------------------------------ merge_fragments


def test_merge_fragments_joins_continuations_but_not_restruck_notes():
    notes = [N(0.0, 0.5, 60), N(0.52, 1.0, 60, has_onset=False), N(1.0, 1.5, 60, onset=0.9), N(0.0, 1.0, 64)]
    out = pp.merge_fragments(notes, max_gap_s=0.05, max_onset=0.5)
    sixty = [(n.start, n.end) for n in out if n.midi == 60]
    assert sixty == [(0.0, 1.0), (1.0, 1.5)]
    assert any(n.midi == 64 for n in out)


def test_merge_fragments_respects_gap():
    out = pp.merge_fragments([N(0.0, 0.5, 60), N(0.8, 1.0, 60, has_onset=False)], max_gap_s=0.1, max_onset=0.5)
    assert len(out) == 2


# ------------------------------------------------------------------ polyphony


def test_limit_polyphony_never_exceeds_the_voice_count():
    notes = [N(0.0, 2.0, 40 + k, amp=0.5 + 0.05 * k) for k in range(8)]  # an 8-note "chord"
    out = pp.limit_polyphony(notes, 6)
    for t in np.linspace(0.0, 2.0, 41):
        assert sum(1 for n in out if n.start <= t < n.end) <= 6
    assert {n.midi for n in out} == {42, 43, 44, 45, 46, 47}  # the two weakest went


def test_limit_polyphony_cuts_an_older_weaker_note():
    held = [N(0.0, 3.0, 40 + k, amp=0.9) for k in range(5)] + [N(0.0, 3.0, 50, amp=0.3)]
    new = N(1.0, 2.0, 60, amp=0.8)
    out = pp.limit_polyphony([*held, new], 6)
    weak = next(n for n in out if n.midi == 50)
    assert weak.end == pytest.approx(1.0)
    assert any(n.midi == 60 for n in out)


# ------------------------------------------------------------------ bass


def test_harmonic_duplicates_are_removed_and_fundamental_kept():
    notes = [N(1.000, 1.50, 40, amp=0.8), N(1.010, 1.45, 52, amp=0.4), N(1.012, 1.40, 64, amp=0.4),
             N(2.000, 2.50, 45, amp=0.8)]
    out = pp.drop_harmonic_duplicates(notes)
    assert [(n.midi, round(n.start, 3)) for n in out] == [(40, 1.0), (45, 2.0)]


def test_weak_low_note_under_a_strong_one_is_the_artefact():
    out = pp.drop_harmonic_duplicates([N(1.0, 1.5, 28, amp=0.2), N(1.0, 1.5, 40, amp=0.8)])
    assert [n.midi for n in out] == [40]


def test_fundamental_without_onset_adopts_the_harmonics_onset():
    low = N(0.90, 1.50, 40, has_onset=False, onset=0.5)
    harm = N(0.99, 1.40, 52, amp=0.4, onset=0.85)
    out = pp.drop_harmonic_duplicates([low, harm])
    assert len(out) == 1 and out[0].midi == 40 and out[0].has_onset
    assert out[0].start == pytest.approx(0.99)


def test_non_harmonic_intervals_are_left_alone():
    out = pp.drop_harmonic_duplicates([N(1.0, 1.5, 40), N(1.0, 1.5, 47)])  # a fifth: not 12/19/24...
    assert len(out) == 2


def test_make_monophonic():
    notes = [
        N(0.0, 1.0, 40), N(0.5, 1.2, 43),  # legato overlap: the first is cut at 0.5
        N(1.5, 2.0, 45, amp=0.5), N(1.52, 2.1, 38, amp=0.9),  # simultaneous: the more confident wins
        N(2.5, 3.5, 40), N(2.8, 3.0, 52, has_onset=False),  # onset-less blip inside a note: dropped
        N(4.0, 4.02, 41), N(4.01, 4.5, 41),  # one note reported twice: merged, not dropped
    ]
    out = pp.make_monophonic(notes, min_duration_s=0.05)
    assert not overlaps(out)
    got = [(round(n.start, 2), round(n.end, 2), n.midi) for n in out]
    assert got == [(0.0, 0.5, 40), (0.5, 1.2, 43), (1.5, 2.1, 38), (2.5, 3.5, 40), (4.0, 4.5, 41)]
    assert all(n.duration >= 0.05 for n in out)


def test_make_monophonic_keeps_an_onsetless_note_that_outlasts_the_sounding_one():
    """Separated waltz bass, 18-20 s: C2 rings into a G2 the model found without an onset.

    The G2 (true onset 19.065 s) outlasts the C2 by half a second, so it is the next note, not
    an artefact of the C2: it must start where the C2 ends instead of being dropped.
    """
    notes = [N(18.112, 19.074, 36), N(19.005, 19.574, 43, has_onset=False), N(19.557, 20.497, 41)]
    out = pp.make_monophonic(notes, min_duration_s=0.06)
    assert [(round(n.start, 3), round(n.end, 3), n.midi) for n in out] == [
        (18.112, 19.074, 36), (19.074, 19.557, 43), (19.557, 20.497, 41)]


def test_make_monophonic_still_drops_onsetless_artefacts():
    out = pp.make_monophonic([
        N(0.0, 1.0, 40), N(0.3, 1.1, 47, has_onset=False),  # ends with it (outlasts by < 0.2 s)
        N(2.0, 3.0, 40), N(2.4, 3.6, 52, has_onset=False),  # outlasts, but an octave above: a harmonic
    ])
    assert [(n.start, n.end, n.midi) for n in out] == [(0.0, 1.0, 40), (2.0, 3.0, 40)]


def test_make_monophonic_orders_a_moved_remainder_after_notes_starting_in_between():
    notes = [N(0.0, 1.0, 40), N(0.2, 2.0, 43, has_onset=False), N(0.6, 0.9, 45)]
    out = pp.make_monophonic(notes)
    assert not overlaps(out)
    assert [(n.start, n.end, n.midi) for n in out] == [(0.0, 0.6, 40), (0.6, 0.9, 45), (0.9, 2.0, 43)]


def test_fix_octaves_moves_a_note_whose_sub_octave_is_as_strong():
    t = np.arange(200) * 0.0116
    frames = np.zeros((200, 88), dtype=np.float32)
    onsets = np.zeros_like(frames)
    frames[50:100, 52 - 21] = 0.6  # the model's note
    frames[50:100, 40 - 21] = 0.55  # its sub-octave, nearly as strong
    frames[120:170, 55 - 21] = 0.6  # a genuine high note (nothing an octave below)
    pg = Posteriorgram(frames, onsets, t)
    notes = [N(t[50], t[99], 52), N(t[120], t[169], 55)]
    moved = pp.fix_octaves(notes, pg, min_midi=23)
    assert moved == 1 and [n.midi for n in notes] == [40, 55]


def test_fix_octaves_leaves_an_octave_jump_over_a_ringing_note_alone():
    t = np.arange(200) * 0.0116
    frames = np.zeros((200, 88), dtype=np.float32)
    frames[0:200, 40 - 21] = 0.6  # E2 played, still ringing under the next note
    frames[100:200, 52 - 21] = 0.6  # E3 played after it
    pg = Posteriorgram(frames, np.zeros_like(frames), t)
    notes = [N(t[0], t[100], 40), N(t[100], t[199], 52)]
    assert pp.fix_octaves(notes, pg, min_midi=23) == 0
    assert [n.midi for n in notes] == [40, 52]


def _level(db_values, hop=0.005):
    return LevelTrack(hop_s=hop, db=np.asarray(db_values, dtype=np.float32))


def test_refine_releases_finds_a_cut_off_note():
    # 0.0-0.30 s sustain at -20 dB, then a fast drop to -45 dB until the next note at 0.40 s.
    db = np.full(120, -20.0)
    db[60:] = -45.0
    db[58:60] = [-25.0, -35.0]
    note = N(0.0, 0.40, 40)
    assert pp.refine_releases([note], _level(db)) == 1
    assert note.end == pytest.approx(0.29, abs=0.011)


def test_refine_releases_ignores_slow_decay_and_recovering_bumps():
    decay = N(0.0, 1.0, 40)
    db = -20.0 - 12.0 * np.linspace(0, 1, 220)  # natural decay: -12 dB over a second
    assert pp.refine_releases([decay], _level(db)) == 0
    assert decay.end == 1.0
    bump = N(0.0, 0.5, 40)
    db2 = np.full(120, -20.0)
    db2[40:44] = -10.0  # drum bleed: up, then back to the sustain level
    assert pp.refine_releases([bump], _level(db2)) == 0


def test_drop_harmonic_ghosts_keeps_real_octave_doublings():
    held = N(0.0, 3.0, 55, amp=0.8)
    ghost = N(1.0, 1.25, 67, amp=0.4)  # short, weak, an octave above a held note
    doubling = N(0.0, 3.0, 67, amp=0.75)  # as long and strong: a real doubling
    other = N(1.0, 1.25, 62, amp=0.4)  # a fifth above (not a harmonic interval): kept
    out = pp.drop_harmonic_ghosts([held, ghost, doubling, other])
    assert ghost not in out and {id(held), id(doubling), id(other)} <= {id(n) for n in out}


def test_extend_soft_starts_walks_back_through_a_slow_attack():
    t = np.arange(300) * 0.0116
    frames = np.full((300, 88), 0.05, dtype=np.float32)
    col = 60 - 21
    frames[90:100, col] = np.linspace(0.16, 0.29, 10)  # the rising attack below the 0.3 threshold
    frames[100:250, col] = 0.7
    pg = Posteriorgram(frames, np.zeros_like(frames), t)
    soft = N(t[100], t[250], 60, has_onset=False)
    struck = N(t[100], t[250], 60, has_onset=True)
    assert pp.extend_soft_starts([soft], pg, low_threshold=0.15) == 1
    assert soft.start == pytest.approx(t[90])
    assert pp.extend_soft_starts([struck], pg, low_threshold=0.15) == 0
    # Never into an earlier note of the same pitch.
    earlier = N(t[80], t[95], 60)
    soft2 = N(t[100], t[250], 60, has_onset=False)
    pp.extend_soft_starts([earlier, soft2], pg, low_threshold=0.15)
    assert soft2.start >= t[95] - 1e-9


# ------------------------------------------------------------------ level-based steps


def test_gate_by_level_drops_notes_in_silence():
    sr = 22050
    sig = np.zeros(sr * 3, dtype=np.float32)
    t = np.arange(sr) / sr
    sig[:sr] = 0.3 * np.sin(2 * np.pi * 110 * t)  # loud first second
    sig[2 * sr:] = 1e-5 * np.sin(2 * np.pi * 110 * t)  # residue at -100 dBFS
    level = level_track(sig, sr)
    notes = [N(0.2, 0.8, 45), N(2.2, 2.8, 45)]
    kept, dropped = pp.gate_by_level(notes, level, abs_floor_db=-60, rel_range_db=45)
    assert dropped == 1 and kept[0].start == 0.2


def test_assign_velocity_is_in_range_and_follows_loudness():
    sr = 22050
    t = np.arange(sr // 2) / sr
    sig = np.concatenate([0.5 * np.sin(2 * np.pi * 110 * t), 0.05 * np.sin(2 * np.pi * 110 * t)]).astype(np.float32)
    notes = [N(0.0, 0.4, 45, amp=0.8), N(0.5, 0.9, 45, amp=0.8)]
    pp.assign_velocity(notes, level_track(sig, sr))
    assert all(1 <= n.velocity <= 127 for n in notes)
    assert notes[0].velocity > notes[1].velocity + 20


def test_finalize_clips_sorts_and_drops_invalid():
    notes = [N(1.0, 1.5, 60), N(-0.2, 0.3, 50), N(2.9, 3.5, 70), N(0.5, 0.505, 55), N(float("nan"), 1.0, 40),
             N(0.1, 0.4, 200)]
    out = pp.finalize(notes, duration_s=3.0, min_duration_s=0.02)
    assert [(n.start, n.end, n.midi) for n in out] == [(0.0, 0.3, 50), (1.0, 1.5, 60), (2.9, 3.0, 70)]
