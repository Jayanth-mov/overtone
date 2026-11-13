"""``chords`` command: audio -> chords.json (spec §3.2, §4.2 ChordsFile)."""

from __future__ import annotations

import os
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import audio, models, weights
from .decode import FrameScores, Segment, Units, beat_units, decode, frame_units, merge_repeats
from .events import EventStream, ProgressSpan
from .io import read_json, tool_info, write_json

DEFAULT_MODEL = "ismir2019"
MODEL_DISPLAY = {"ismir2019": "ISMIR2019 large-vocab", "btc": "BTC large-vocab"}
# What ``--source auto`` uses when separated stems exist (decided on the fixtures with stems from
# the separation tool; see README "Evaluation").
AUTO_SOURCE_WITH_STEMS = "mix"


@dataclass(frozen=True)
class DecodeParams:
    frame_penalty: float  # cost of a chord change between two frames (no beats given)
    beat_penalty: float  # cost of a change on a beat
    downbeat_penalty: float  # cost of a change on a downbeat


# Penalties are in the units of each model's emission scores (log-likelihood per frame).
# ISMIR2019: upstream's own switch penalty (30) at 43 frames/s; on beats the same 30, slightly
# cheaper (22) on downbeats. BTC runs at 10.8 frames/s with normalised log-posteriors. Fixture
# scores are flat over ISMIR 15-45 and BTC 6-10; on a real song (README "Evaluation") these
# values leave no chord shorter than a beat while keeping agreement with the published chords.
DECODE: dict[str, DecodeParams] = {
    "ismir2019": DecodeParams(frame_penalty=30.0, beat_penalty=30.0, downbeat_penalty=22.0),
    "btc": DecodeParams(frame_penalty=10.0, beat_penalty=10.0, downbeat_penalty=7.0),
}


class InputError(RuntimeError):
    """Bad command-line input (missing file, unreadable beats…)."""


@dataclass
class BeatsInput:
    beats: list[float]
    downbeats: list[float]


def read_beats(path: Path) -> BeatsInput:
    data = read_json(path)
    if not isinstance(data, dict) or not isinstance(data.get("beats"), list):
        raise InputError(f"{path} is not a beats file (expected a 'beats' list)")
    try:
        beats = [float(b) for b in data["beats"]]
        downbeats = [float(b) for b in data.get("downbeats") or []]
    except (TypeError, ValueError) as exc:
        raise InputError(f"{path}: beat times must be numbers") from exc
    return BeatsInput(beats, downbeats)


def compute_scores(model: str, y: np.ndarray, models_dir: Path, device: str, progress=None) -> FrameScores:
    paths = weights.require(models_dir, model)
    if model == "ismir2019":
        return models.ismir2019_scores(y, paths, device, progress=progress or models._noop)
    if model == "btc":
        return models.btc_scores(y, paths[0], device, progress=progress or models._noop)
    raise ValueError(f"unknown chord model {model!r}")


def average_scores(a: FrameScores, b: FrameScores) -> FrameScores:
    """Log-linear pooling of two runs of the same model on two renderings of the same song."""
    n = min(len(a.times), len(b.times))
    loglik = (a.loglik[:n] + b.loglik[:n]) / 2.0
    logpost = (a.logpost[:n] + b.logpost[:n]) / 2.0
    m = logpost.max(axis=1, keepdims=True)
    logpost = logpost - (m + np.log(np.exp(logpost - m).sum(axis=1, keepdims=True)))
    return FrameScores(a.labels, a.times[:n], loglik, logpost, a.hop_s, a.model, dict(a.info))


def make_units(model: str, scores: FrameScores, duration: float, beats: BeatsInput | None) -> tuple[Units, bool]:
    params = DECODE[model]
    if beats is not None:
        units = beat_units(beats.beats, beats.downbeats, duration, params.beat_penalty, params.downbeat_penalty)
        if units is not None:
            return units, True
    return frame_units(scores.times, scores.hop_s, duration, params.frame_penalty), False


def finalize(segments: list[Segment], duration: float) -> list[dict]:
    """Contiguous, rounded segments covering [0, duration]; consecutive repeats merged.

    Times are rounded to 0.1 ms. A segment that vanishes in rounding is absorbed by its
    neighbours; when that leaves two segments with the same label side by side, they are
    merged with a duration-weighted confidence (like :func:`merge_repeats`).
    """
    total = round(duration, 4)
    out: list[dict] = []
    for s in merge_repeats([s for s in segments if s.end > s.start]):
        start = out[-1]["end"] if out else 0.0  # exactly contiguous after rounding
        end = min(round(min(duration, s.end), 4), total)
        if end <= start:
            continue
        if out and out[-1]["label"] == s.label:
            prev = out[-1]
            d1, d2 = prev["end"] - prev["start"], end - start
            prev["confidence"] = (prev["confidence"] * d1 + float(s.confidence) * d2) / (d1 + d2)
            prev["end"] = end
            continue
        out.append({"start": start, "end": end, "label": s.label, "confidence": float(s.confidence)})
    if out:
        out[-1]["end"] = total
    for c in out:
        c["confidence"] = round(min(max(c["confidence"], 0.0), 1.0), 3)
    return out


def select_source(source: str, stems_dir: Path | None) -> str:
    """Resolve ``--source auto`` to ``AUTO_SOURCE_WITH_STEMS`` when harmonic stems exist, else the mix."""
    if source != "auto":
        return source
    if stems_dir is not None and any(n in audio.stem_paths(stems_dir) for n in audio.HARMONIC_STEMS):
        return AUTO_SOURCE_WITH_STEMS
    return "mix"


def run(args, events: EventStream) -> list[str]:
    t0 = time.monotonic()
    input_path = Path(args.input)
    if not input_path.is_file():
        raise InputError(f"input audio not found: {input_path}")
    duration = audio.audio_duration(input_path)
    if duration <= 0:
        raise InputError(f"input audio is empty: {input_path}")
    stems_dir = Path(args.stems_dir) if args.stems_dir else None
    if stems_dir is not None and not stems_dir.is_dir():
        events.log(f"stems folder {stems_dir} does not exist; using the mix", "warning")
        stems_dir = None
    beats = None
    if args.beats:
        beats_path = Path(args.beats)
        if not beats_path.is_file():
            raise InputError(f"beats file not found: {beats_path}")
        beats = read_beats(beats_path)
    model = args.model
    device = args.device
    models_dir = Path(args.models_dir)
    weights.require(models_dir, model)  # fail fast, before decoding audio

    progress = ProgressSpan(events, 0.0, 1.0)
    source = select_source(args.source, stems_dir)
    progress(0.02, "Loading audio")
    ys: list[tuple[str, np.ndarray]] = []
    if source in ("mix", "both"):
        ys.append(("mix", audio.load_mono(input_path, models.SAMPLE_RATE)))
    if source in ("stems", "both"):
        stem_src = None
        if stems_dir is not None:
            stem_src = audio.load_harmonic_stems(stems_dir, models.SAMPLE_RATE, audio.audio_info(input_path),
                                                 lambda m: events.log(m, "warning"))
        if stem_src is None:
            events.log("no bass/guitar/piano/other stems available; using the mix", "warning")
            if not ys:
                ys.append(("mix", audio.load_mono(input_path, models.SAMPLE_RATE)))
        else:
            events.log(f"chord input: {stem_src.description}")
            ys.append(("stems", stem_src.y))
    if len(ys) == 1 and ys[0][0] == "mix":
        events.log("chord input: full mix")

    span = progress.sub(0.05, 0.9)
    results: list[FrameScores] = []
    for k, (name, y) in enumerate(ys):
        sub = span.sub(k / len(ys), (k + 1) / len(ys))
        results.append(compute_scores(model, y, models_dir, device, progress=sub))
    scores = results[0] if len(results) == 1 else average_scores(results[0], results[1])

    progress(0.92, "Decoding chord sequence")
    units, on_beats = make_units(model, scores, duration, beats)
    if beats is not None and not on_beats:
        events.log("beats file has fewer than two usable beats; decoding without beats", "warning")
    chords = finalize(decode(scores, units), duration)
    used = "+".join(name for name, _ in ys)
    events.log(f"{len(chords)} chord segments ({MODEL_DISPLAY[model]}, input {used}, "
               f"{'beat-synchronous' if on_beats else 'frame-level'} decoding)")

    out_dir = Path(os.path.abspath(args.out))  # the result event lists absolute, normalised paths
    out_dir.mkdir(parents=True, exist_ok=True)
    out_file = out_dir / "chords.json"
    write_json(out_file, {
        "tool": tool_info(MODEL_DISPLAY[model], device, time.monotonic() - t0),
        "chords": chords,
    })
    progress(1.0, "Chords done")
    return [str(out_file)]
