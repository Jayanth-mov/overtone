"""``key`` command: global key with scored alternatives (spec §3.2, §4.2 KeyFile).

Two kinds of evidence, combined into a score for each of the 24 major/minor keys:

1. **Pitch-class profile correlation.** A chroma vector is taken from the harmonic part of
   the mix (HPSS removes drums), using a tuning-corrected constant-Q transform with log
   compression; treble and bass ranges are folded separately and the bass is added at half
   weight (bass lines dwell on the tonic and fifth). It is correlated with three published key
   profiles (Krumhansl-Kessler 1982, Temperley 2007 Kostka-Payne, Albrecht-Shanahan 2013) and
   the three Pearson correlations are averaged.
2. **Chord evidence** (when ``--chords`` is given): a duration- and confidence-weighted
   log-likelihood of the chord sequence under each key, from a table of how often each chord
   (root relative to the tonic + triad family) occurs in major and minor keys. This is a
   graded diatonic fit: diatonic chords score high, the tonic chord highest, common borrowed
   chords (bVII, iv in major; V and IV in minor) moderately, chromatic chords low. Starting and
   ending on the tonic chord add a bonus. Chords separate relative keys (G major vs E minor)
   far better than chroma does.

The scores become probabilities with a softmax; ``confidence`` is the winner's probability and
``alternatives`` lists the next most likely keys with theirs.
"""

from __future__ import annotations

import os
import time
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from . import audio, harte
from .events import EventStream, ProgressSpan
from .io import read_json, tool_info, write_json

SAMPLE_RATE = 22050
MAJOR_TONICS = ("C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B")
MINOR_TONICS = ("C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B")

# Key profiles, index 0 = tonic (major, minor).
PROFILES: dict[str, tuple[np.ndarray, np.ndarray]] = {
    "krumhansl_kessler": (
        np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]),
        np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]),
    ),
    "temperley_kostka_payne": (
        np.array([0.748, 0.060, 0.488, 0.082, 0.670, 0.460, 0.096, 0.715, 0.104, 0.366, 0.057, 0.400]),
        np.array([0.712, 0.084, 0.474, 0.618, 0.049, 0.460, 0.105, 0.747, 0.404, 0.067, 0.133, 0.330]),
    ),
    "albrecht_shanahan": (
        np.array([0.238, 0.006, 0.111, 0.006, 0.137, 0.094, 0.016, 0.214, 0.009, 0.080, 0.008, 0.081]),
        np.array([0.220, 0.006, 0.104, 0.123, 0.019, 0.103, 0.012, 0.214, 0.062, 0.022, 0.061, 0.052]),
    ),
}

# Relative frequency of chords in a key: (semitones above the tonic, triad family) -> weight.
# Hand-set from common-practice and pop harmony conventions; only ratios matter. Diatonic
# chords dominate; borrowing between the parallel modes (i, iv, bVII… in major; I, IV, V… in
# minor) is kept symmetric so that chord-quality errors of the recogniser (major/minor thirds)
# cannot swing the mode on their own.
CHORD_TABLE: dict[str, dict[tuple[int, str], float]] = {
    "major": {
        (0, "maj"): 30, (2, "min"): 8, (4, "min"): 4, (5, "maj"): 18, (7, "maj"): 18, (9, "min"): 10,
        (11, "dim"): 1.5,
        (10, "maj"): 3, (5, "min"): 1.5, (0, "min"): 1.5, (2, "maj"): 2, (4, "maj"): 1.5, (9, "maj"): 1,
        (8, "maj"): 1, (3, "maj"): 1, (7, "min"): 1, (0, "aug"): 0.3, (7, "aug"): 0.3, (6, "dim"): 0.5,
        (1, "dim"): 0.3, (8, "dim"): 0.3,
    },
    "minor": {
        (0, "min"): 30, (2, "dim"): 2, (3, "maj"): 10, (5, "min"): 9, (7, "maj"): 9, (7, "min"): 5,
        (8, "maj"): 12, (10, "maj"): 12, (11, "dim"): 1.5,
        (5, "maj"): 2, (0, "maj"): 1.5, (2, "min"): 1, (1, "maj"): 0.5, (3, "aug"): 0.3, (10, "min"): 0.5,
    },
}
CHORD_FLOOR = 0.3  # weight of any chord not in the table
# Weights of the score terms (in "nats" of the final softmax).
PROFILE_WEIGHT = 15.0  # x mean correlation (top-two differences: ~0.02 ambiguous .. ~0.2 clear)
CHORD_WEIGHT = 4.0  # x mean per-second chord log-likelihood (an "effective number" of independent chords)
TONIC_END_BONUS = 1.0  # last chord is the key's tonic triad
TONIC_START_BONUS = 0.5  # first chord is the key's tonic triad
N_ALTERNATIVES = 4


@dataclass
class KeyEstimate:
    index: int  # 0..11 major tonic pc, 12..23 minor tonic pc
    probs: np.ndarray  # (24,)
    profile_corr: np.ndarray  # (24,)
    chord_score: np.ndarray | None  # (24,)
    details: dict = field(default_factory=dict)


def key_name(index: int) -> tuple[str, str]:
    return (MINOR_TONICS[index % 12], "minor") if index >= 12 else (MAJOR_TONICS[index % 12], "major")


def _table_logprob(mode: str) -> np.ndarray:
    """(12, families) log-probabilities over (relative root, family)."""
    fams = FAMILIES
    w = np.full((12, len(fams)), CHORD_FLOOR)
    for (rel, fam), weight in CHORD_TABLE[mode].items():
        w[rel, fams.index(fam)] = weight
    # Ambiguous chords (sus, power) take the better of the major/minor reading at that root.
    for amb in ("sus4", "sus2", "power", "other"):
        k = fams.index(amb)
        w[:, k] = np.maximum(w[:, fams.index("maj")], w[:, fams.index("min")]) * 0.8
    w = w / w.sum()
    return np.log(w)


FAMILIES = ("maj", "min", "dim", "aug", "sus4", "sus2", "power", "other")
_TABLE = {"major": _table_logprob("major"), "minor": _table_logprob("minor")}


# --------------------------------------------------------------------------- #
# Evidence 1: chroma vs key profiles
# --------------------------------------------------------------------------- #


CHROMA_HOP = 2048  # ~93 ms at 22.05 kHz
HPSS_TIME_FRAMES = 17  # ~1.6 s: sustained (harmonic) energy survives a median over this many frames
HPSS_FREQ_BINS = 17  # ~5.7 semitones: broadband (percussive) energy survives a median across these bins


def harmonic_chroma(y: np.ndarray, sr: int = SAMPLE_RATE) -> tuple[np.ndarray, np.ndarray]:
    """Global (treble, bass) pitch-class energy of the harmonic part of ``y``; each sums to 1.

    Harmonic/percussive separation is done by median filtering directly on the constant-Q
    magnitude (Fitzgerald-style soft mask), which is ~40x cheaper than STFT-domain HPSS.
    """
    import librosa
    from scipy.ndimage import median_filter

    if len(y) < sr // 2 or not np.any(np.abs(y) > 1e-6):
        return np.zeros(12), np.zeros(12)
    # 3 bins per semitone, with semitone s covering bins 3s..3s+2 (centre 3s+1), C1..B7;
    # tuning=None estimates the recording's deviation from A440 first.
    fmin = librosa.note_to_hz("C1") * 2.0 ** (-1.0 / 36.0)
    c = np.abs(librosa.cqt(y, sr=sr, hop_length=CHROMA_HOP, fmin=fmin, n_bins=7 * 36, bins_per_octave=36,
                           tuning=None, pad_mode="constant"))
    harm = median_filter(c, size=(1, HPSS_TIME_FRAMES), mode="nearest")
    perc = median_filter(c, size=(HPSS_FREQ_BINS, 1), mode="nearest")
    c = c * harm**2 / np.maximum(harm**2 + perc**2, 1e-20)
    ref = np.percentile(c, 99.5) if np.any(c > 0) else 1.0
    comp = np.log1p(100.0 * c / max(ref, 1e-10))  # log compression: loud bass must not dominate
    semis = comp.reshape(84, 3, -1).sum(axis=1)  # (84 semitones from C1, frames)
    energy = semis.sum(axis=1)
    bass = energy[:24].reshape(2, 12).sum(axis=0)  # C1..B2 (33-123 Hz)
    treble = energy[24:].reshape(5, 12).sum(axis=0)  # C3..B7
    return _unit(treble), _unit(bass)


def _unit(v: np.ndarray) -> np.ndarray:
    s = float(v.sum())
    return v / s if s > 0 else np.zeros_like(v)


def profile_correlations(chroma: np.ndarray) -> np.ndarray:
    """Mean Pearson correlation of a 12-bin chroma with each profile, for all 24 keys."""
    out = np.zeros(24)
    if chroma.sum() <= 0 or np.allclose(chroma, chroma[0]):
        return out
    for major, minor in PROFILES.values():
        for pc in range(12):
            out[pc] += np.corrcoef(chroma, np.roll(major, pc))[0, 1]
            out[12 + pc] += np.corrcoef(chroma, np.roll(minor, pc))[0, 1]
    return out / len(PROFILES)


# --------------------------------------------------------------------------- #
# Evidence 2: chords
# --------------------------------------------------------------------------- #


@dataclass
class ChordObs:
    start: float
    end: float
    root: int
    family: str
    weight: float  # seconds x confidence


def chord_observations(chords: list[dict]) -> list[ChordObs]:
    obs = []
    for c in chords:
        try:
            start, end = float(c["start"]), float(c["end"])
            parsed = harte.parse(str(c["label"]))
        except (KeyError, TypeError, ValueError):
            continue
        if parsed is None or not (np.isfinite(start) and np.isfinite(end)) or end <= start:
            continue
        conf = c.get("confidence", 1.0)
        conf = float(conf) if isinstance(conf, (int, float)) and np.isfinite(conf) else 1.0
        obs.append(ChordObs(start, end, parsed.root, parsed.family, (end - start) * (0.25 + 0.75 * min(max(conf, 0), 1))))
    obs.sort(key=lambda o: o.start)
    return obs


def chord_scores(obs: list[ChordObs]) -> np.ndarray | None:
    """Per-key chord evidence: weighted mean log-likelihood x CHORD_WEIGHT + tonic bonuses."""
    total = sum(o.weight for o in obs)
    if not obs or total <= 0:
        return None
    out = np.zeros(24)
    first, last = obs[0], obs[-1]
    for index in range(24):
        tonic = index % 12
        mode = "minor" if index >= 12 else "major"
        table = _TABLE[mode]
        ll = sum(o.weight * table[(o.root - tonic) % 12, FAMILIES.index(o.family)] for o in obs) / total
        tonic_family = "min" if mode == "minor" else "maj"
        bonus = 0.0
        if last.root == tonic and last.family == tonic_family:
            bonus += TONIC_END_BONUS
        if first.root == tonic and first.family == tonic_family:
            bonus += TONIC_START_BONUS
        out[index] = CHORD_WEIGHT * ll + bonus
    return out


# --------------------------------------------------------------------------- #
# Combination
# --------------------------------------------------------------------------- #


def combine(treble: np.ndarray, bass: np.ndarray, chord_obs: list[ChordObs] | None) -> KeyEstimate:
    chroma = _unit(treble + 0.5 * bass) if (treble.sum() + bass.sum()) > 0 else np.zeros(12)
    corr = profile_correlations(chroma)
    score = PROFILE_WEIGHT * corr
    cscore = chord_scores(chord_obs) if chord_obs else None
    if cscore is not None:
        # Only differences between keys matter; centre for readability of the details.
        score = score + (cscore - cscore.max())
    score = score - score.max()
    probs = np.exp(score)
    probs /= probs.sum()
    best = int(np.argmax(probs))
    return KeyEstimate(best, probs, corr, cscore, {"chroma": chroma})


def estimate(y: np.ndarray | None, chords: list[dict] | None) -> KeyEstimate:
    treble, bass = harmonic_chroma(y) if y is not None else (np.zeros(12), np.zeros(12))
    obs = chord_observations(chords) if chords else None
    return combine(treble, bass, obs)


def to_key_file(est: KeyEstimate) -> dict:
    tonic, mode = key_name(est.index)
    order = [int(i) for i in np.argsort(-est.probs) if int(i) != est.index][:N_ALTERNATIVES]
    alternatives = []
    for i in order:
        t, m = key_name(i)
        alternatives.append({"tonic": t, "mode": m, "score": round(float(est.probs[i]), 4)})
    return {"tonic": tonic, "mode": mode, "confidence": round(float(est.probs[est.index]), 4),
            "alternatives": alternatives}


def read_chords(path: Path) -> list[dict]:
    data = read_json(path)
    if not isinstance(data, dict) or not isinstance(data.get("chords"), list):
        raise ValueError(f"{path} is not a chords file (expected a 'chords' list)")
    return [c for c in data["chords"] if isinstance(c, dict)]


def run(args, events: EventStream) -> list[str]:
    t0 = time.monotonic()
    input_path = Path(args.input)
    if not input_path.is_file():
        raise FileNotFoundError(f"input audio not found: {input_path}")
    progress = ProgressSpan(events, 0.0, 1.0)
    chords = None
    if args.chords:
        chords_path = Path(args.chords)
        if not chords_path.is_file():
            raise FileNotFoundError(f"chords file not found: {chords_path}")
        try:
            chords = read_chords(chords_path)
        except ValueError as exc:  # the key is still well defined from the audio alone
            events.log(f"ignoring the chords file: {exc}", "warning")
    progress(0.05, "Loading audio")
    y = audio.load_mono(input_path, SAMPLE_RATE)
    progress(0.2, "Harmonic chroma")
    est = estimate(y, chords)
    result = to_key_file(est)
    used = "key profiles + chords" if est.chord_score is not None else "key profiles"
    if chords is not None and est.chord_score is None:
        events.log("chords file has no usable chords; key from audio only", "warning")
    alts = ", ".join(f"{a['tonic']} {a['mode']} {a['score']:.2f}" for a in result["alternatives"])
    events.log(f"key {result['tonic']} {result['mode']} (p={result['confidence']:.2f}; {used}); next: {alts}")
    out_dir = Path(os.path.abspath(args.out))  # the result event lists absolute, normalised paths
    out_dir.mkdir(parents=True, exist_ok=True)
    out_file = out_dir / "key.json"
    write_json(out_file, {"tool": tool_info("Key profiles + chords" if est.chord_score is not None else "Key profiles",
                                            "cpu", time.monotonic() - t0), **result})
    progress(1.0, "Key done")
    return [str(out_file)]
