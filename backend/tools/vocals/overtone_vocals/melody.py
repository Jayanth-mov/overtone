"""``vocals melody``: SwiftF0 pitch track + note segmentation -> ``melody.json`` (MelodyFile).

Output (spec §4.2)::

    {"tool": {...},
     "f0": {"hop_s": 0.016, "t0_s": 0.0, "hz": [...], "confidence": [...]},   # hz = 0 where unvoiced
     "notes": [{"start", "end", "midi", "pitch", "confidence"}, ...]}

``f0.hz`` is the cleaned pitch the notes were built from (octave jumps folded, tracker
dropouts bridged), 0 wherever the segmenter judged the frame unvoiced; ``f0.confidence`` is
SwiftF0's raw voicing confidence, so a consumer can apply its own threshold.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import f0
from .audio import load_mono
from .protocol import Protocol
from .results import tool_info, write_json
from .segment import SEGMENTER_VERSION, SegmenterConfig, midi_to_hz, segment_notes

RESULT_FILE = "melody.json"


@dataclass
class MelodyResult:
    doc: dict
    path: Path


def model_label() -> str:
    return f"{f0.model_name()} + overtone note segmenter v{SEGMENTER_VERSION}"


def build_document(track: f0.PitchTrack, duration_s: float, cfg: SegmenterConfig | None = None,
                   elapsed_s: float = 0.0) -> dict:
    """The MelodyFile document for a pitch track (pure; used by the command and the tests)."""
    seg = segment_notes(track.hz, track.confidence, track.loudness_db, track.hop_s, track.t0_s, cfg)
    hz = np.where(seg.voiced & np.isfinite(seg.midi), midi_to_hz(np.nan_to_num(seg.midi, nan=0.0)), 0.0)
    notes = []
    for n in seg.notes:
        start = max(0.0, n.start)
        end = min(duration_s, n.end) if duration_s > 0 else n.end
        if end - start <= 0.0:
            continue
        pitch = round(float(n.pitch), 3)
        notes.append({
            "start": round(start, 4),
            "end": round(end, 4),
            "midi": int(np.floor(pitch + 0.5)),  # from the written pitch, so the two always agree
            "pitch": pitch,
            "confidence": round(float(n.confidence), 3),
        })
    return {
        "tool": tool_info(model_label(), "cpu", elapsed_s),
        "f0": {
            "hop_s": track.hop_s,
            "t0_s": round(track.t0_s, 6),
            "hz": [round(float(v), 2) for v in hz],
            "confidence": [round(float(c), 3) for c in track.confidence],
        },
        "notes": notes,
    }


def run(input_path: Path, out_dir: Path, proto: Protocol, threads: int | None = None, device: str = "auto") -> list[str]:
    started = time.monotonic()
    proto.progress(0.02, "Reading the vocals stem", force=True)
    audio = load_mono(input_path, f0.SAMPLE_RATE)
    proto.log(f"vocals stem: {audio.duration_s:.2f} s at {audio.source_rate} Hz")
    if device == "mps":
        proto.log("SwiftF0 is a small ONNX model and always runs on the CPU (--device mps is ignored)")

    proto.progress(0.1, "Tracking vocal pitch (SwiftF0)", force=True)
    t = time.monotonic()
    track = f0.track(audio.samples, f0.SAMPLE_RATE, threads=threads)
    proto.log(f"SwiftF0: {len(track.hz)} frames of {track.hop_s * 1000:.0f} ms in {time.monotonic() - t:.2f} s")

    proto.progress(0.7, "Segmenting notes", force=True)
    doc = build_document(track, audio.duration_s)
    notes = doc["notes"]
    voiced = sum(1 for v in doc["f0"]["hz"] if v > 0)
    doc["tool"]["elapsed_s"] = round(time.monotonic() - started, 3)
    path = write_json(out_dir / RESULT_FILE, doc)

    if notes:
        lo = min(n["midi"] for n in notes)
        hi = max(n["midi"] for n in notes)
        proto.log(f"{len(notes)} notes, range MIDI {lo}-{hi}, voiced {voiced * track.hop_s:.1f} s "
                  f"of {audio.duration_s:.1f} s")
    else:
        proto.log("no sung notes found (the vocals stem is silent or unpitched)", level="warning")
    proto.progress(1.0, f"Melody: {len(notes)} notes", force=True)
    return [str(path)]
