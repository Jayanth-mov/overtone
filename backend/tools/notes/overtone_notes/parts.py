"""Per-part settings: which model, its thresholds, and the clean-up each part gets.

Frequency ranges (MIDI): bass 23-67 (B0 30.9 Hz .. G4 392 Hz: five-string low B up to the
top of a 24-fret bass); guitar 38-88 (D2 73.4 Hz, so drop-D tuning fits, .. E6 1319 Hz, the
24th fret of the top string); piano and other use Basic Pitch's full range A0-C8.

Thresholds were chosen on the synthetic fixtures (see README "Evaluation"); they stay close
to upstream's defaults on purpose, because separated stems are noisier than the fixtures.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .basicpitch import DecodeParams

PART_NAMES: tuple[str, ...] = ("piano", "guitar", "bass", "other")
ENGINES: tuple[str, ...] = ("transkun", "basic-pitch")


@dataclass(frozen=True)
class PartConfig:
    name: str
    engine: str  # default engine: "transkun" or "basic-pitch"
    decode: DecodeParams = field(default_factory=DecodeParams)  # Basic Pitch note creation
    min_duration_s: float = 0.03  # shorter notes are dropped at the end
    merge_gap_s: float = 0.0  # merge_fragments: max gap (0 = off)
    merge_max_onset: float = 0.5  # merge_fragments: a later fragment with a weaker onset joins the earlier
    max_polyphony: int = 0  # 0 = unlimited
    monophonic: bool = False
    gate_abs_db: float = -60.0  # gate_by_level: absolute floor (dBFS)
    gate_rel_db: float = 45.0  # gate_by_level: dB below the stem's loud passages
    refine_onsets: bool = False  # onsets.refine_onsets: snap to audio transients, demote unconfirmed ones
    refine_weak_onset: float = 0.65  # ... an onset weaker than this needs a transient to stay an onset
    promote_onsets: bool = False  # ... and onset-less notes starting at a transient get it (monophonic parts)
    drop_ghosts: bool = False  # postprocess.drop_harmonic_ghosts (held, harmonically rich sounds)
    soft_start_threshold: float = 0.0  # postprocess.extend_soft_starts low threshold (0 = off)


PARTS: dict[str, PartConfig] = {
    # Transkun for piano; the decode settings apply only if Basic Pitch is forced (--engine).
    "piano": PartConfig(
        name="piano",
        engine="transkun",
        decode=DecodeParams(min_midi=21, max_midi=108),
        min_duration_s=0.02,
    ),
    "guitar": PartConfig(
        name="guitar",
        engine="basic-pitch",
        decode=DecodeParams(onset_threshold=0.45, frame_threshold=0.3, min_note_frames=7, min_midi=38, max_midi=88,
                            infer_onsets=False, melodia_trick=False, merge_peak_frames=4),
        min_duration_s=0.05,
        merge_gap_s=0.03,
        max_polyphony=6,
    ),
    "bass": PartConfig(
        name="bass",
        engine="basic-pitch",
        decode=DecodeParams(onset_threshold=0.5, frame_threshold=0.3, min_note_frames=7, min_midi=23, max_midi=67,
                            infer_onsets=True, melodia_trick=True, merge_peak_frames=8, merge_dip_ratio=0.8),
        min_duration_s=0.06,
        merge_gap_s=0.03,
        monophonic=True,
        refine_onsets=True,
        promote_onsets=True,
    ),
    # "other" is mostly held sounds (pads, strings, organ, synths): onsets without an audible
    # transient are continuations, and fragments of one pitch are joined across short gaps.
    "other": PartConfig(
        name="other",
        engine="basic-pitch",
        decode=DecodeParams(onset_threshold=0.5, frame_threshold=0.3, min_note_frames=11, min_midi=21, max_midi=108,
                            infer_onsets=True, melodia_trick=True, merge_peak_frames=4),
        min_duration_s=0.1,
        merge_gap_s=0.15,
        merge_max_onset=0.5,
        refine_onsets=True,
        refine_weak_onset=1.01,  # every onset needs a transient
        drop_ghosts=True,
        soft_start_threshold=0.15,  # half the frame threshold: hysteresis for slow attacks
    ),
}


def config_for(part: str) -> PartConfig:
    try:
        return PARTS[part]
    except KeyError:
        raise ValueError(f"unknown part {part!r}; expected one of {', '.join(PART_NAMES)}") from None
