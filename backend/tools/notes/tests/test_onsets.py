"""SuperFlux onset envelope and onset refinement on synthetic signals."""

from __future__ import annotations

import numpy as np
import pytest
from conftest import render_notes

from overtone_notes.onsets import onset_envelope, refine_onsets
from overtone_notes.postprocess import Note

SR = 22050


def test_plucks_give_peaks_at_their_onsets():
    starts = [0.5, 1.1, 1.6, 2.3, 2.75]
    sig = render_notes([(s, s + 0.4, 40 + 2 * i) for i, s in enumerate(starts)], 3.5, sr=SR)
    env = onset_envelope(sig, SR)
    peaks = env.peaks * env.hop_s
    assert len(peaks) == len(starts)
    assert np.allclose(peaks, starts, atol=0.015)


def test_held_modulated_tone_has_no_peaks():
    t = np.arange(SR * 4) / SR
    # A pad-like tone: slow attack, vibrato and tremolo, no transients.
    f = 220 * (1 + 0.004 * np.sin(2 * np.pi * 5.5 * t))
    phase = 2 * np.pi * np.cumsum(f) / SR
    amp = np.minimum(1.0, t / 0.4) * (1 + 0.2 * np.sin(2 * np.pi * 3.0 * t))
    sig = (0.2 * amp * (np.sin(phase) + 0.5 * np.sin(2 * phase))).astype(np.float32)
    env = onset_envelope(sig, SR)
    assert env.peaks.size == 0


def test_silence_and_tiny_inputs():
    assert onset_envelope(np.zeros(SR * 2, dtype=np.float32), SR).peaks.size == 0
    assert onset_envelope(np.zeros(100, dtype=np.float32), SR).flux.size >= 0


def test_refine_snaps_early_onsets_and_demotes_unconfirmed_weak_ones():
    sig = render_notes([(1.0, 1.6, 40), (2.0, 2.6, 43)], 3.0, sr=SR)
    env = onset_envelope(sig, SR)
    early = Note(start=0.93, end=1.6, midi=40, onset_strength=0.9)  # model onset 70 ms early
    ghost = Note(start=1.45, end=1.6, midi=40, onset_strength=0.5)  # weak onset inside a held note
    strong_ghost = Note(start=1.45, end=1.9, midi=52, onset_strength=0.9)  # strong: keeps its onset
    late_window = Note(start=1.85, end=2.01, midi=43, onset_strength=0.5)  # next note's transient is past its end
    ref = refine_onsets([early, ghost, strong_ghost, late_window], env)
    assert early.start == pytest.approx(1.0, abs=0.015)
    assert not ghost.has_onset and strong_ghost.has_onset and not late_window.has_onset
    assert (ref.snapped, ref.demoted, ref.promoted) == (1, 2, 0)


def test_promote_gives_onsetless_notes_the_transient_they_start_at():
    """A low note found without a model onset (it rose early, before the pluck) takes the pluck's time."""
    sig = render_notes([(1.0, 1.6, 40), (2.0, 2.6, 43)], 3.0, sr=SR)
    env = onset_envelope(sig, SR)
    early = Note(start=0.93, end=1.6, midi=40, onset_strength=0.0, has_onset=False)
    held = Note(start=1.3, end=1.6, midi=40, onset_strength=0.0, has_onset=False)  # no transient near: stays
    ref = refine_onsets([early, held], env, promote=True)
    assert early.has_onset and early.start == pytest.approx(1.0, abs=0.015)
    assert not held.has_onset and held.start == 1.3
    assert (ref.snapped, ref.demoted, ref.promoted) == (0, 0, 1)
    untouched = Note(start=0.93, end=1.6, midi=40, onset_strength=0.0, has_onset=False)
    assert refine_onsets([untouched], env).promoted == 0 and not untouched.has_onset  # off by default
