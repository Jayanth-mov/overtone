"""Stem -> notes for one part: model run plus part-specific clean-up.

Shared by the CLI (``python -m overtone_notes transcribe``) and the fixture evaluation
(``python -m overtone_notes.evaluate``), so both measure exactly the same code path.
"""

from __future__ import annotations

import gc
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from . import postprocess as pp
from . import weights
from .audio import Audio, level_track, resample
from .basicpitch import SAMPLE_RATE as BP_SAMPLE_RATE
from .basicpitch import BasicPitchModel, Posteriorgram, decode_notes
from .onsets import onset_envelope, refine_onsets
from .parts import ENGINES, PartConfig, config_for

MODEL_TITLES = {"transkun": "Transkun v2", "basic-pitch": "Basic Pitch (ONNX)"}
# A stem is treated as silent (no model run, empty result) unless at least SILENCE_MIN_S of it
# (in total) is louder than SILENCE_DB.  Separation leaves an absent instrument's stem at about
# -83 to -95 dBFS; a part that plays for only a few seconds of the song must still count.
SILENCE_DB = -80.0
SILENCE_MIN_S = 0.2

Progress = Callable[[float, str], None]
Log = Callable[[str, str], None]


@dataclass
class Outcome:
    part: str
    engine: str
    model: str
    device: str
    notes: list[pp.Note]
    pedal: list[tuple[float, float]] = field(default_factory=list)
    stats: dict[str, float] = field(default_factory=dict)


def _noop_progress(fraction: float, message: str) -> None:  # pragma: no cover - trivial
    pass


def _noop_log(message: str, level: str = "info") -> None:  # pragma: no cover - trivial
    pass


def transcribe_audio(audio: Audio, part: str, *, engine: str = "auto", device: str = "auto",
                     models_dir: Path | None = None, progress: Progress | None = None,
                     log: Log | None = None) -> Outcome:
    """Transcribe one stem.  ``progress`` receives 0..1 for this whole call."""
    progress = progress or _noop_progress
    log = log or _noop_log
    cfg = config_for(part)
    if engine == "auto":
        engine = cfg.engine
    if engine not in ENGINES:
        raise ValueError(f"unknown engine {engine!r}; expected auto or one of {', '.join(ENGINES)}")

    mono = audio.mono()
    level = level_track(mono, audio.sample_rate)
    loud_db = level.percentile_db(95.0)
    present_db = level.loudest_db(SILENCE_MIN_S)
    if present_db < SILENCE_DB:
        log(f"The {part} stem is silent (its loudest {SILENCE_MIN_S:g} s stay below {present_db:.0f} dBFS); "
            f"no notes.", "warning")
        return Outcome(part=part, engine=engine, model=MODEL_TITLES[engine], device="cpu", notes=[],
                       stats={"loud_db": loud_db, "present_db": present_db})

    if engine == "transkun":
        outcome = _run_transkun(audio, cfg, device, models_dir, progress, log)
    else:
        if device == "mps":
            log("Basic Pitch runs on the CPU (ONNX Runtime); --device mps only affects Transkun.", "info")
        outcome = _run_basic_pitch(audio, mono, cfg, models_dir, progress, log)

    raw = len(outcome.notes)
    notes, gated = pp.gate_by_level(outcome.notes, level, abs_floor_db=cfg.gate_abs_db, rel_range_db=cfg.gate_rel_db)
    if gated:
        log(f"Dropped {gated} of {raw} notes that start in near-silent passages of the stem.", "info")
    if engine == "basic-pitch":
        pp.assign_velocity(notes, level)
    elif cfg.monophonic:
        # The Basic Pitch chain already makes monophonic parts one note at a time; a forced
        # Transkun run (--engine transkun --part bass) must honour the same contract.
        notes = pp.make_monophonic(notes, min_duration_s=cfg.min_duration_s)
    outcome.notes = pp.finalize(notes, audio.duration_s, cfg.min_duration_s)
    if part != "piano" and outcome.pedal:
        # NotesFile.pedal is the piano's sustain pedal; it stays empty for every other part,
        # even when Transkun was forced onto a non-piano stem.
        log(f"Ignored {len(outcome.pedal)} sustain-pedal spans: pedal is reported for the piano part only.", "info")
        outcome.pedal = []
    outcome.pedal = _clean_pedal(outcome.pedal, audio.duration_s)
    outcome.stats.update({"raw_notes": raw, "gated": gated, "notes": len(outcome.notes), "loud_db": loud_db})
    progress(1.0, f"{len(outcome.notes)} {part} notes")
    return outcome


# --------------------------------------------------------------------------- Transkun


def _run_transkun(audio: Audio, cfg: PartConfig, device: str, models_dir: Path | None,
                  progress: Progress, log: Log) -> Outcome:
    from .piano import TranskunModel, pick_device

    weights_path = weights.resolve(weights.TRANSKUN_WEIGHTS, models_dir)
    conf_path = weights.resolve(weights.TRANSKUN_CONF, models_dir)
    dev = pick_device(device)
    progress(0.02, f"Loading Transkun v2 ({dev})")
    model = TranskunModel(weights_path, conf_path, dev, log=log)
    x = resample(audio.samples, audio.sample_rate, model.fs)
    progress(0.08, "Transcribing piano")
    try:
        result = model.transcribe(x, progress=lambda f, m: progress(0.08 + 0.87 * f, m))
    except Exception as exc:  # MPS kernels can be missing or run out of memory; CPU always works
        if dev != "mps":
            raise
        log(f"Transkun failed on the GPU ({type(exc).__name__}: {exc}); retrying on the CPU.", "warning")
        _release_mps()
        model.to("cpu")
        result = model.transcribe(x, progress=lambda f, m: progress(0.5 + 0.45 * f, m))
    rtf = result.seconds / max(audio.duration_s, 1e-6)
    log(f"Transkun v2 on {result.device}: {result.segments} segments in {result.seconds:.1f} s "
        f"({1 / rtf if rtf > 0 else 0:.1f}x real time); {len(result.notes)} notes, {len(result.pedal)} pedal spans.",
        "info")
    # Transkun gives no per-note confidence; its velocity stands in where notes compete
    # (make_monophonic on a forced monophonic part).
    notes = [pp.Note(start=n.start, end=n.end, midi=n.midi, velocity=n.velocity, amplitude=n.velocity / 127.0)
             for n in result.notes]
    del model
    _release_mps()
    return Outcome(part=cfg.name, engine="transkun", model=MODEL_TITLES["transkun"], device=result.device,
                   notes=notes, pedal=result.pedal,
                   stats={"model_s": result.seconds, "segments": result.segments})


def _release_mps() -> None:
    gc.collect()
    try:
        import torch

        if torch.backends.mps.is_available():
            torch.mps.empty_cache()
    except Exception:  # best effort only
        pass


# --------------------------------------------------------------------------- Basic Pitch


def _run_basic_pitch(audio: Audio, mono: np.ndarray, cfg: PartConfig, models_dir: Path | None,
                     progress: Progress, log: Log) -> Outcome:
    onnx_path = weights.resolve(weights.BASIC_PITCH_ONNX, models_dir)
    progress(0.02, "Loading Basic Pitch")
    model = BasicPitchModel(onnx_path)
    x = resample(mono, audio.sample_rate, BP_SAMPLE_RATE)
    started = time.perf_counter()
    pg = model.predict(x, progress=lambda f, m: progress(0.05 + 0.75 * f, m))
    model_s = time.perf_counter() - started
    progress(0.82, "Creating notes")
    events = decode_notes(pg, cfg.decode)
    notes = pp.from_events(events, pg)
    raw = len(notes)
    notes = clean_basic_pitch(notes, pg, cfg, x, log)
    log(f"Basic Pitch: {pg.n_frames} frames in {model_s:.2f} s; {raw} raw notes, {len(notes)} after clean-up.", "info")
    return Outcome(part=cfg.name, engine="basic-pitch", model=MODEL_TITLES["basic-pitch"], device=model.device,
                   notes=notes, stats={"model_s": model_s})


def clean_basic_pitch(notes: list[pp.Note], pg: Posteriorgram, cfg: PartConfig, mono22k: np.ndarray,
                      log: Log | None = None) -> list[pp.Note]:
    """The part-specific clean-up chain for Basic Pitch notes (before gating and velocity).

    ``mono22k`` is the stem as fed to the model (mono, 22 050 Hz): onset refinement and
    release detection look at it directly.
    """
    log = log or _noop_log
    if cfg.refine_onsets:
        ref = refine_onsets(notes, onset_envelope(mono22k, BP_SAMPLE_RATE), weak_onset=cfg.refine_weak_onset,
                            promote=cfg.promote_onsets)
        log(f"Onsets: {ref.snapped} snapped to the audio's transients, {ref.demoted} without a transient "
            f"treated as continuations" + (f", {ref.promoted} found at a transient" if cfg.promote_onsets else "")
            + ".", "info")
    if cfg.monophonic:
        notes = pp.drop_harmonic_duplicates(notes)
    if cfg.merge_gap_s > 0:
        notes = pp.merge_fragments(notes, cfg.merge_gap_s, cfg.merge_max_onset)
    if cfg.drop_ghosts:
        before = len(notes)
        notes = pp.drop_harmonic_ghosts(notes)
        if before > len(notes):
            log(f"Dropped {before - len(notes)} short, weak notes on the harmonics of held notes.", "info")
    if cfg.soft_start_threshold > 0:
        pp.extend_soft_starts(notes, pg, low_threshold=cfg.soft_start_threshold)
    if cfg.monophonic:
        notes = pp.make_monophonic(notes, min_duration_s=cfg.min_duration_s)
        moved = pp.fix_octaves(notes, pg, min_midi=cfg.decode.min_midi)
        if moved:
            log(f"Moved {moved} {cfg.name} notes down an octave (their sub-octave was as strong).", "info")
        released = pp.refine_releases(notes, level_track(mono22k, BP_SAMPLE_RATE, win_s=0.02, hop_s=0.005),
                                      min_duration_s=cfg.min_duration_s)
        if released:
            log(f"Ended {released} {cfg.name} notes at their audible release.", "info")
    if cfg.max_polyphony > 0:
        notes = pp.limit_polyphony(notes, cfg.max_polyphony)
    return notes


def _clean_pedal(spans: list[tuple[float, float]], duration_s: float) -> list[tuple[float, float]]:
    """Clip to the file, drop blips under 50 ms, merge overlapping spans."""
    out: list[tuple[float, float]] = []
    for start, end in sorted(spans):
        start = max(0.0, start)
        end = min(duration_s, end)
        if end - start < 0.05:
            continue
        if out and start <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], end))
        else:
            out.append((start, end))
    return out


def notes_document(outcome: Outcome, version: str, elapsed_s: float) -> dict:
    """The ``notes.<part>.json`` document (docs/spec.md §4.2, schema.NotesFile)."""
    return {
        "tool": {"name": "notes", "version": version, "model": outcome.model, "device": outcome.device,
                 "elapsed_s": round(float(elapsed_s), 3)},
        "part": outcome.part,
        "notes": [{"start": round(n.start, 4), "end": round(n.end, 4), "midi": int(n.midi), "velocity": int(n.velocity)}
                  for n in outcome.notes],
        "pedal": [{"start": round(s, 4), "end": round(e, 4)} for s, e in outcome.pedal],
    }
