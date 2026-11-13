"""Key: key.json cross-checked with chord and melody evidence (docs/spec.md §6 step 2).

The key detector's answer is the prior. Duration-weighted pitch-class
histograms of the chords (chord tones, root doubled) and of the vocal melody
are correlated with the Krumhansl-Kessler key profiles for all 24 keys. The
detector is overruled only when the evidence clearly prefers another key and
the detector itself was not confident; relative major/minor confusions are
settled by which tonic chord the song actually dwells on and ends on. A user
override always wins. Only the spelling of the key depends on this (relative
keys share a signature), so the tonic/mode choice is mostly for display.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from ..schema import KeyFile, ScoreKey
from .theory import ChordSpec, Key, key_from_pc, normalize_key, parse_key

_KK_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
_KK_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])

# Thresholds on correlation differences (correlations are in -1..1).
SWITCH_MARGIN = 0.15  # evidence must beat the detector's key by this much ...
SWITCH_MAX_CONFIDENCE = 0.6  # ... and the detector must be less confident than this
DISAGREE_MARGIN = 0.08  # report a disagreement above this margin


@dataclass
class ChordSample:
    spec: ChordSpec | None
    duration: float
    start: float = 0.0


@dataclass
class KeyResult:
    key: Key
    score_key: ScoreKey
    warnings: list[str] = field(default_factory=list)


def key_correlations(hist: np.ndarray) -> np.ndarray:
    """Correlation of a 12-bin histogram with all keys: index = pc (major) or 12 + pc (minor)."""
    out = np.zeros(24)
    if hist.sum() <= 0 or np.allclose(hist, hist[0]):
        return out
    for pc in range(12):
        out[pc] = np.corrcoef(hist, np.roll(_KK_MAJOR, pc))[0, 1]
        out[12 + pc] = np.corrcoef(hist, np.roll(_KK_MINOR, pc))[0, 1]
    return out


def chord_histogram(chords: list[ChordSample]) -> np.ndarray:
    hist = np.zeros(12)
    for c in chords:
        if c.spec is None or not np.isfinite(c.duration) or c.duration <= 0:
            continue
        for rel in c.spec.quality.pcs:
            pc = (c.spec.root_pc + rel) % 12
            hist[pc] += c.duration * (2.0 if rel == 0 else 1.0)
        if c.spec.bass_pc is not None:
            hist[c.spec.bass_pc] += 0.5 * c.duration
    return hist


def melody_histogram(notes: list[tuple[int, float, float]]) -> np.ndarray:
    """notes: (midi, duration_s, confidence)."""
    hist = np.zeros(12)
    for midi, dur, conf in notes:
        if np.isfinite(dur) and dur > 0:
            hist[midi % 12] += dur * max(0.05, conf if np.isfinite(conf) else 0.05)
    return hist


def _index(key: Key) -> int:
    return key.tonic_pc + (12 if key.mode == "minor" else 0)


def _key_at(index: int) -> Key:
    return key_from_pc(index % 12, "minor" if index >= 12 else "major")


def _relative(index: int) -> int:
    return (index + 9) % 12 + 12 if index < 12 else (index - 12 + 3) % 12


def _tonic_weight(chords: list[ChordSample], index: int) -> float:
    """How much the song dwells on (and ends on) the tonic triad of a key."""
    pc = index % 12
    family = "min" if index >= 12 else "maj"
    total = 0.0
    real = [c for c in chords if c.spec is not None and c.duration > 0]
    for c in real:
        assert c.spec is not None
        if c.spec.root_pc == pc and c.spec.quality.family == family:
            total += c.duration
    if real:
        # Ending on the tonic counts as much as one more average-length chord.
        last = max(real, key=lambda c: c.start)
        assert last.spec is not None
        if last.spec.root_pc == pc and last.spec.quality.family == family:
            total += sum(c.duration for c in real) / len(real)
    return total


def estimate_key(key_file: KeyFile | None, chords: list[ChordSample],
                 melody: list[tuple[int, float, float]], override: tuple[str, str] | None) -> KeyResult:
    warnings: list[str] = []
    if override is not None:
        key = parse_key(*override)
        if key is not None:
            return KeyResult(key, ScoreKey(tonic=str(key.tonic), mode=key.mode, fifths=key.fifths, confidence=1.0))
        warnings.append(f"Ignored key override {override[0]} {override[1]} (not a key).")

    tool_key: Key | None = None
    tool_conf = 0.0
    if key_file is not None:
        tool_key = parse_key(key_file.tonic, key_file.mode)
        tool_conf = float(np.clip(key_file.confidence, 0.0, 1.0))
        if tool_key is None:
            warnings.append(f"Key detector returned an unknown key {key_file.tonic!r}; ignored it.")

    ch = chord_histogram(chords)
    mel = melody_histogram(melody)
    hist = np.zeros(12)
    if ch.sum() > 0:
        hist += 0.6 * ch / ch.sum()
    if mel.sum() > 0:
        hist += (0.4 if ch.sum() > 0 else 1.0) * mel / mel.sum()
    corr = key_correlations(hist)
    has_evidence = hist.sum() > 0 and np.any(corr != 0)

    if tool_key is None and not has_evidence:
        warnings.append("Key unknown (no key detection, chords or melody yet); assumed C major.")
        key = key_from_pc(0, "major")
        return KeyResult(key, ScoreKey(tonic="C", mode="major", fifths=0, confidence=0.0), warnings)

    order = np.argsort(-corr)
    best = int(order[0])
    ev_margin = float(corr[order[0]] - corr[order[1]]) if has_evidence else 0.0
    # Map the evidence margin (typically 0..0.3) to a 0..1 confidence.
    ev_conf = float(np.clip(0.35 + 2.5 * ev_margin, 0.0, 0.95)) if has_evidence else 0.0

    if tool_key is None:
        key = _key_at(best)
        rel = _relative(best)
        if _tonic_weight(chords, rel) > 1.5 * _tonic_weight(chords, best):
            key = _key_at(rel)
        confidence = ev_conf
    elif not has_evidence:
        key, confidence = tool_key, tool_conf
    else:
        t = _index(tool_key)
        key, confidence = tool_key, tool_conf
        if best == t:
            confidence = max(tool_conf, ev_conf)
        elif best == _relative(t):
            # Relative major/minor: same signature; decide by the tonic chord.
            rel = _relative(t)
            if (_tonic_weight(chords, rel) > 1.5 * max(_tonic_weight(chords, t), 1e-9)
                    and tool_conf < 0.8):
                # Spell the new tonic within the detector's signature (D# minor -> F# major).
                key = normalize_key(tool_key.spell(rel % 12), "minor" if rel >= 12 else "major")
                warnings.append(f"Key adjusted from {tool_key.name} to its relative {key.name} "
                                "(the song centres on that tonic chord).")
            confidence = min(max(tool_conf, ev_conf), 0.9)
        else:
            margin = float(corr[best] - corr[t])
            alt_best = _key_at(best)
            in_alts = False
            for alt in key_file.alternatives if key_file else []:
                parsed = parse_key(alt.tonic, alt.mode)
                in_alts = in_alts or (parsed is not None and _index(parsed) == best)
            threshold = SWITCH_MARGIN * (0.6 if in_alts else 1.0)
            if margin > threshold and tool_conf < SWITCH_MAX_CONFIDENCE:
                key = alt_best
                confidence = float(np.clip(ev_conf * 0.8, 0.0, 0.9))
                warnings.append(f"Key changed from {tool_key.name} (detector) to {key.name} "
                                "(chords and melody fit it better).")
            elif margin > DISAGREE_MARGIN:
                confidence = tool_conf * 0.8
                warnings.append(f"Key detector says {tool_key.name} but chords and melody suggest "
                                f"{alt_best.name}; use the key fix if spellings look wrong.")
    key = normalize_key(key.tonic, key.mode)
    if confidence < 0.4:
        warnings.append(f"Key {key.name} is uncertain (confidence {confidence:.0%}).")
    return KeyResult(key, ScoreKey(tonic=str(key.tonic), mode=key.mode, fifths=key.fifths,
                                   confidence=round(float(confidence), 3)), warnings)
