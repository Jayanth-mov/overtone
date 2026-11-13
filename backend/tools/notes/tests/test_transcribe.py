"""transcribe_audio: the part contract around the models (silence, pedal, monophony)."""

from __future__ import annotations

import numpy as np
import pytest
from conftest import render_notes

import overtone_notes.transcribe as tr
from overtone_notes import postprocess as pp
from overtone_notes.audio import Audio, LevelTrack, level_track

SR = 44100


def _audio(mono: np.ndarray, sr: int = SR) -> Audio:
    return Audio(samples=np.stack([mono, mono], axis=1).astype(np.float32), sample_rate=sr)


def test_loudest_db_counts_total_time_not_a_percentile():
    db = np.full(10_000, -90.0, dtype=np.float32)  # 100 s of residue at 10 ms per frame
    db[5000:5300] = -20.0  # 3 s of music
    level = LevelTrack(hop_s=0.01, db=db)
    assert level.percentile_db(95.0) == pytest.approx(-90.0)  # a percentile misses a short part
    assert level.loudest_db(0.2) == pytest.approx(-20.0)
    assert level.loudest_db(3.0) == pytest.approx(-20.0)
    assert level.loudest_db(3.5) == pytest.approx(-90.0)
    assert LevelTrack(hop_s=0.01, db=np.zeros(0, dtype=np.float32)).loudest_db(0.2) == -120.0


def test_a_short_part_in_a_long_quiet_stem_is_transcribed():
    """A bass that plays 2 s of a 90 s stem (separation residue elsewhere) is not 'silent'."""
    rng = np.random.default_rng(1)
    total = 90.0
    sig = (rng.standard_normal(int(total * SR)) * 10 ** (-92 / 20)).astype(np.float32)  # residue, -92 dBFS
    phrase = [(40.0, 40.45, 40), (40.5, 40.95, 45), (41.0, 41.9, 43)]
    sig += render_notes(phrase, total, sr=SR, gain=0.3)
    out = tr.transcribe_audio(_audio(sig), "bass")
    assert [n.midi for n in out.notes] == [40, 45, 43]
    assert all(abs(n.start - s) < 0.03 for n, (s, _, _) in zip(out.notes, phrase))


def test_residue_only_stem_is_silent():
    rng = np.random.default_rng(2)
    sig = (rng.standard_normal(SR * 20) * 10 ** (-88 / 20)).astype(np.float32)
    logs = []
    out = tr.transcribe_audio(_audio(sig), "piano", log=lambda m, level="info": logs.append((level, m)))
    assert out.notes == [] and out.pedal == []
    assert any(level == "warning" and "silent" in m for level, m in logs)


def _fake_transkun(notes, pedal):
    def run(audio, cfg, device, models_dir, progress, log):
        return tr.Outcome(part=cfg.name, engine="transkun", model=tr.MODEL_TITLES["transkun"], device="cpu",
                          notes=[pp.Note(start=s, end=e, midi=m, velocity=v, amplitude=v / 127) for s, e, m, v in notes],
                          pedal=list(pedal))
    return run


def test_forced_transkun_keeps_the_part_contract(monkeypatch):
    """--engine transkun on a bass stem: one note at a time, and no pedal (piano only)."""
    sig = render_notes([(0.5, 3.5, 40)], 4.0, decay=0.3)  # loud throughout: the level gate keeps every note
    chord = [(0.50, 1.50, 40, 90), (0.51, 1.40, 47, 60), (1.20, 2.50, 43, 80), (2.6, 3.0, 45, 70)]
    pedal = [(0.4, 2.0), (2.2, 3.5)]
    monkeypatch.setattr(tr, "_run_transkun", _fake_transkun(chord, pedal))
    bass = tr.transcribe_audio(_audio(sig), "bass", engine="transkun")
    assert bass.pedal == []
    assert all(a.end <= b.start + 1e-9 for a, b in zip(bass.notes, bass.notes[1:]))
    assert [n.midi for n in bass.notes] == [40, 43, 45]  # the simultaneous, quieter fifth lost
    piano = tr.transcribe_audio(_audio(sig), "piano", engine="transkun")
    assert piano.pedal == pedal and len(piano.notes) == 4


def test_level_track_reference_on_real_shaped_input():
    """Sanity: a -20 dBFS sine reads about -23 dB RMS in every full frame."""
    t = np.arange(SR) / SR
    lv = level_track((0.1 * np.sin(2 * np.pi * 110 * t)).astype(np.float32), SR)
    assert np.allclose(lv.db[5:-5], -23.0, atol=0.2)
