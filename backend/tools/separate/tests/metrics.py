"""Separation quality metrics for the tests and benchmarks (no extra dependencies).

``sdr`` is the plain signal-to-distortion ratio over the whole track (both channels):
``10 log10(sum s^2 / sum (s - s_hat)^2)``, the "utterance SDR" used by the MDX challenges and
MVSEP.  It is not BSS-eval: no filtering or framewise median.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import soundfile as sf

EPS = 1e-12


def read(path: Path) -> np.ndarray:
    """(channels, samples) float32."""
    data, _ = sf.read(str(path), dtype="float32", always_2d=True)
    return np.ascontiguousarray(data.T)


def sdr(reference: np.ndarray, estimate: np.ndarray) -> float:
    ref = reference.astype(np.float64)
    err = ref - estimate.astype(np.float64)
    return 10.0 * math.log10((np.square(ref).sum() + EPS) / (np.square(err).sum() + EPS))


def correlation(a: np.ndarray, b: np.ndarray) -> float:
    """Pearson correlation of two multichannel signals, flattened."""
    a = a.astype(np.float64).ravel()
    b = b.astype(np.float64).ravel()
    a = a - a.mean()
    b = b - b.mean()
    den = math.sqrt(float(np.dot(a, a)) * float(np.dot(b, b)))
    return float(np.dot(a, b) / den) if den > 0 else 0.0


def energy_db(x: np.ndarray, ref: np.ndarray) -> float:
    """Energy of ``x`` relative to ``ref`` (dB)."""
    return 10.0 * math.log10((np.square(x.astype(np.float64)).sum() + EPS) /
                             (np.square(ref.astype(np.float64)).sum() + EPS))


def load_truth(fixture_dir: Path) -> tuple[np.ndarray, dict[str, np.ndarray], dict]:
    truth = json.loads((fixture_dir / "truth.json").read_text())
    mix = read(fixture_dir / "mix.flac")
    # Stem names come from truth.json, never from globbing (exFAT AppleDouble "._*" files).
    stems = {name: read(fixture_dir / "stems" / f"{name}.flac") for name in truth["stems"]}
    return mix, stems, truth


def targets_for(produced: list[str], truth_stems: dict[str, np.ndarray], mix: np.ndarray) -> dict[str, np.ndarray]:
    """The ground truth each produced stem should be compared with.

    A model without guitar/piano stems puts them into "other", so its "other" target is the
    sum of every true stem it does not produce.  Stems absent from the song have a silent
    target (their SDR is undefined; use leakage instead).
    """
    out: dict[str, np.ndarray] = {}
    for name in produced:
        if name == "other":
            rest = [s for s in truth_stems if s not in produced or s == "other"]
            out[name] = np.sum([truth_stems[s] for s in rest], axis=0) if rest else np.zeros_like(mix)
        else:
            out[name] = truth_stems.get(name, np.zeros_like(mix))
    return out


def evaluate(out_dir: Path, fixture_dir: Path) -> dict:
    """Per-stem SDR (dB) / leakage and vocal correlations for one separation run."""
    mix, truth_stems, _ = load_truth(fixture_dir)
    sep = json.loads((out_dir / "separation.json").read_text())
    produced = {name: read(out_dir / rel) for name, rel in sep["stems"].items()}
    targets = targets_for(list(produced), truth_stems, mix)
    report: dict = {"sdr": {}, "leakage_db": {}, "residual_db": None, "vocal_corr": {}}
    for name, est in produced.items():
        target = targets[name]
        if np.square(target).sum() > 0:
            report["sdr"][name] = round(sdr(target, est), 2)
        else:
            report["leakage_db"][name] = round(energy_db(est, mix), 2)
    report["residual_db"] = round(energy_db(mix - np.sum(list(produced.values()), axis=0), mix), 2)
    if "vocals" in produced:
        for name, ref in truth_stems.items():
            report["vocal_corr"][name] = round(correlation(produced["vocals"], ref), 4)
    return report
