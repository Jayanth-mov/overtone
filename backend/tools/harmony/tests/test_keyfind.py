from __future__ import annotations

import numpy as np
import pytest

from overtone_harmony import keyfind
from overtone_harmony.keyfind import MAJOR_TONICS, MINOR_TONICS


def _chords(seq: list[tuple[str, float]]) -> list[dict]:
    out, t = [], 0.0
    for label, dur in seq:
        out.append({"start": t, "end": t + dur, "label": label, "confidence": 0.9})
        t += dur
    return out


def _name(est) -> tuple[str, str]:
    return keyfind.key_name(est.index)


def test_key_names_cover_24_keys():
    names = {keyfind.key_name(i) for i in range(24)}
    assert len(names) == 24
    assert keyfind.key_name(7) == ("G", "major") and keyfind.key_name(12 + 2) == ("D", "minor")
    assert set(MAJOR_TONICS) >= {"F#", "Db", "Bb"} and set(MINOR_TONICS) >= {"C#", "G#", "Eb"}


def test_profile_correlation_finds_scale_tonic():
    # C major scale, tonic and dominant emphasised
    chroma = np.zeros(12)
    chroma[[0, 2, 4, 5, 7, 9, 11]] = [3, 1, 2, 1.5, 2.5, 1, 0.8]
    corr = keyfind.profile_correlations(chroma / chroma.sum())
    assert int(np.argmax(corr)) == 0
    assert keyfind.profile_correlations(np.ones(12) / 12).tolist() == [0.0] * 24


def test_chords_separate_relative_keys():
    # Fixture B: D minor (vs its relative F major) — V7 (A7) and the tonic Dm decide it.
    waltz = _chords([("D:min", 1.4), ("A:7", 1.4), ("D:min", 1.4), ("G:min", 1.4), ("C:maj", 1.4), ("F:maj", 1.4),
                     ("A:7", 1.4), ("D:min", 2.8)] * 2 + [("G:min", 1.4), ("A:7", 1.4), ("D:min", 1.4)])
    est = keyfind.combine(np.zeros(12), np.zeros(12), keyfind.chord_observations(waltz))
    assert _name(est) == ("D", "minor")
    # Fixture A: G major (vs E minor)
    pop = _chords([("G:maj", 2.5), ("E:min", 2.5), ("C:maj", 2.5), ("D:maj", 2.5)] * 3
                  + [("C:maj", 2.5), ("G:maj", 2.5), ("D:maj", 2.5), ("E:min", 2.5), ("C:maj", 2.5), ("G:maj", 2.5),
                     ("D:7", 2.5), ("E:min", 2.5), ("C:maj7", 2.5), ("G:maj", 5.0)])
    est = keyfind.combine(np.zeros(12), np.zeros(12), keyfind.chord_observations(pop))
    assert _name(est) == ("G", "major")
    # An A minor song that dwells on and ends on Am (same chords as C major)
    am = _chords([("A:min", 4), ("F:maj", 2), ("G:maj", 2), ("A:min", 4), ("D:min", 2), ("E:7", 2), ("A:min", 4)] * 2)
    est = keyfind.combine(np.zeros(12), np.zeros(12), keyfind.chord_observations(am))
    assert _name(est) == ("A", "minor")


def test_no_chord_and_garbage_labels_are_ignored():
    obs = keyfind.chord_observations([
        {"start": 0, "end": 1, "label": "N"},
        {"start": 1, "end": 1, "label": "C:maj"},  # zero length
        {"start": 2, "end": 3, "label": "not-a-chord"},
        {"start": 3, "end": 4, "label": "C:maj", "confidence": float("nan")},
    ])
    assert len(obs) == 1 and obs[0].root == 0 and obs[0].family == "maj"
    assert keyfind.chord_scores([]) is None


def test_key_file_shape():
    est = keyfind.combine(np.zeros(12), np.zeros(12), keyfind.chord_observations(_chords([("E:maj", 2), ("A:maj", 2),
                                                                                          ("B:7", 2), ("E:maj", 4)])))
    kf = keyfind.to_key_file(est)
    assert (kf["tonic"], kf["mode"]) == ("E", "major")
    assert 0.0 < kf["confidence"] <= 1.0
    alts = kf["alternatives"]
    assert len(alts) == keyfind.N_ALTERNATIVES
    assert all((a["tonic"], a["mode"]) != ("E", "major") for a in alts)
    assert [a["score"] for a in alts] == sorted((a["score"] for a in alts), reverse=True)
    assert kf["confidence"] >= alts[0]["score"]
    assert kf["confidence"] + sum(a["score"] for a in alts) <= 1.0 + 1e-6


def test_audio_only_key_on_synthetic_cadences(write_wav, workdir):
    from conftest import synth_chords

    from overtone_harmony import audio

    # I-IV-V-I in A major, twice, rendered with harmonic tones
    prog = [([57, 61, 64, 69], 1.2), ([62, 66, 69, 74], 1.2), ([64, 68, 71, 76], 1.2), ([57, 61, 64, 69], 2.0)] * 2
    path = write_wav(workdir / "a_major.wav", synth_chords(prog))
    y = audio.load_mono(path, keyfind.SAMPLE_RATE)
    est = keyfind.estimate(y, None)
    assert _name(est) == ("A", "major")


def test_silence_gives_a_valid_low_confidence_answer():
    est = keyfind.estimate(np.zeros(keyfind.SAMPLE_RATE * 3, dtype=np.float32), None)
    kf = keyfind.to_key_file(est)
    assert kf["confidence"] == pytest.approx(1 / 24, abs=1e-3)
