"""Overtone data contract.

This module is the single source of truth for every JSON document the system
exchanges: the song record, each ML tool's output file, and the smart lead
sheet ("score").  ``frontend/src/score/types.ts`` mirrors it and
``docs/spec.md`` §4 describes it -- change all three together.

Conventions
-----------
* Seconds are floats measured from the start of the song's ``audio.wav``.
* Musical time is integer ticks, ``PPQ`` per quarter note, from the start of bar 0.
* Pitches are MIDI note numbers (60 = middle C).
* Tools emit seconds only; the score builder is the only place that produces ticks.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

PPQ = 480
SCORE_VERSION = 1

CANONICAL_STEMS: tuple[str, ...] = ("vocals", "drums", "bass", "guitar", "piano", "other")

StageName = Literal["ingest", "rhythm", "separate", "harmony", "melody", "lyrics", "notes", "score"]
STAGE_ORDER: tuple[StageName, ...] = (
    "ingest",
    "rhythm",
    "separate",
    "harmony",
    "melody",
    "lyrics",
    "notes",
    "score",
)
StageStatus = Literal["pending", "running", "done", "error", "skipped"]
SongStatus = Literal["queued", "processing", "ready", "error"]
Mode = Literal["major", "minor"]
Quality = Literal["fast", "best"]


class Model(BaseModel):
    """Base for all contract models: unknown fields are rejected so drift is caught early."""

    model_config = ConfigDict(extra="forbid")


# --------------------------------------------------------------------------- #
# Song record  (data/songs/<id>/song.json)
# --------------------------------------------------------------------------- #


class StageState(Model):
    status: StageStatus = "pending"
    progress: float = Field(0.0, ge=0.0, le=1.0)
    message: str | None = None
    started_at: str | None = None
    finished_at: str | None = None
    error: str | None = None
    model: str | None = None


class KeyOverride(Model):
    tonic: str
    mode: Mode


class ChordEdit(Model):
    tick: int
    symbol: str


class LyricEdit(Model):
    note_tick: int
    text: str


class ScoreOverrides(Model):
    """User quick-fixes, applied every time the score is (re)built."""

    tempo_multiplier: Literal[0.5, 1, 2] = 1
    downbeat_shift: int = 0
    beats_per_bar: int | None = None
    key: KeyOverride | None = None
    chord_edits: list[ChordEdit] = Field(default_factory=list)
    lyric_edits: list[LyricEdit] = Field(default_factory=list)


class SongOptions(Model):
    quality: Quality = "best"
    language: str | None = None


def _default_stages() -> dict[str, StageState]:
    return {name: StageState() for name in STAGE_ORDER}


class Song(Model):
    id: str
    title: str
    artist: str | None = None
    filename: str
    created_at: str
    duration_s: float = 0.0
    sample_rate: int = 44100
    channels: int = 2
    size_bytes: int = 0
    status: SongStatus = "queued"
    stages: dict[StageName, StageState] = Field(default_factory=_default_stages)
    stems: list[str] = Field(default_factory=list)
    has_score: bool = False
    options: SongOptions = Field(default_factory=SongOptions)
    overrides: ScoreOverrides = Field(default_factory=ScoreOverrides)


# --------------------------------------------------------------------------- #
# Tool outputs  (data/songs/<id>/analysis/*.json, stems/separation.json)
# --------------------------------------------------------------------------- #


class ToolInfo(Model):
    name: str
    version: str
    model: str
    device: str
    elapsed_s: float


class BeatsFile(Model):
    tool: ToolInfo
    beats: list[float]
    downbeats: list[float]  # subset of beats


class SectionSpan(Model):
    start: float
    end: float
    label: str


class SectionsFile(Model):
    tool: ToolInfo
    sections: list[SectionSpan]


class ChordSpan(Model):
    start: float
    end: float
    label: str  # Harte syntax: "C:maj", "A:min7", "G:7/3", "N"
    confidence: float = 1.0


class ChordsFile(Model):
    tool: ToolInfo
    chords: list[ChordSpan]


class KeyCandidate(Model):
    tonic: str
    mode: Mode
    score: float


class KeyFile(Model):
    tool: ToolInfo
    tonic: str
    mode: Mode
    confidence: float
    alternatives: list[KeyCandidate] = Field(default_factory=list)


class F0Track(Model):
    hop_s: float
    t0_s: float = 0.0
    hz: list[float]  # 0 where unvoiced
    confidence: list[float]


class RawMelodyNote(Model):
    start: float
    end: float
    midi: int
    pitch: float  # fractional MIDI (median over the note)
    confidence: float = 1.0


class MelodyFile(Model):
    tool: ToolInfo
    f0: F0Track
    notes: list[RawMelodyNote]


class LyricWordSpan(Model):
    start: float
    end: float
    text: str
    confidence: float = 1.0


class LyricSegment(Model):
    start: float
    end: float
    text: str
    words: list[LyricWordSpan] = Field(default_factory=list)


class LyricsFile(Model):
    tool: ToolInfo
    language: str
    segments: list[LyricSegment]


class RawNote(Model):
    start: float
    end: float
    midi: int
    velocity: int = Field(80, ge=0, le=127)


class PedalSpan(Model):
    start: float
    end: float


class NotesFile(Model):
    tool: ToolInfo
    part: str
    notes: list[RawNote]
    pedal: list[PedalSpan] = Field(default_factory=list)


class SeparationFile(Model):
    tool: ToolInfo
    stems: dict[str, str]  # stem name -> file name relative to the stems folder
    sample_rate: int
    num_samples: int


# --------------------------------------------------------------------------- #
# The smart lead sheet  (data/songs/<id>/score.json)
# --------------------------------------------------------------------------- #


class TimeSignature(Model):
    numerator: int = 4
    denominator: int = 4


class ScoreKey(Model):
    tonic: str
    mode: Mode
    fifths: int = Field(ge=-7, le=7)
    confidence: float = 0.0


class Bar(Model):
    index: int
    tick: int
    ticks: int
    start_s: float
    end_s: float
    beats_s: list[float]
    pickup: bool = False


class Section(Model):
    label: str
    start_bar: int
    end_bar: int  # exclusive
    start_s: float
    end_s: float


class ChordEvent(Model):
    tick: int
    dur: int
    start_s: float
    end_s: float
    symbol: str  # display: "Am7", "G/B", "N.C."
    root: str | None
    quality: str
    bass: str | None = None
    simple: str
    confidence: float = 1.0


class MelodyNote(Model):
    tick: int
    dur: int
    midi: int
    start_s: float
    end_s: float
    cents: float = 0.0
    lyric: str | None = None  # trailing "-" = word continues; "_" = held syllable
    confidence: float = 1.0


class LyricWord(Model):
    text: str
    start_s: float
    end_s: float
    tick: int
    confidence: float = 1.0


class LyricLine(Model):
    start_s: float
    end_s: float
    text: str
    words: list[LyricWord] = Field(default_factory=list)


class PartNote(Model):
    tick: int
    dur: int
    midi: int
    velocity: int = 80
    start_s: float
    end_s: float


class Score(Model):
    version: Literal[1] = SCORE_VERSION
    song_id: str
    title: str
    duration_s: float
    ppq: Literal[480] = PPQ
    time_signature: TimeSignature = Field(default_factory=TimeSignature)
    tempo_bpm: float
    key: ScoreKey
    bars: list[Bar]
    sections: list[Section] = Field(default_factory=list)
    chords: list[ChordEvent] = Field(default_factory=list)
    melody: list[MelodyNote] = Field(default_factory=list)
    lyrics: list[LyricLine] = Field(default_factory=list)
    parts: dict[str, list[PartNote]] = Field(default_factory=dict)
    sources: dict[str, str] = Field(default_factory=dict)
    warnings: list[str] = Field(default_factory=list)


# --------------------------------------------------------------------------- #
# API payloads
# --------------------------------------------------------------------------- #


class PeaksResponse(Model):
    sample_rate: int
    samples_per_bin: int
    channels: int
    length: int  # number of bins
    data: str  # base64 of int8 [min, max] pairs: bin-major, channel-minor


class SpectrogramMeta(Model):
    px_per_second: float
    tile_width: int
    height: int
    f_min: float
    f_max: float
    scale: Literal["log", "mel", "linear"]
    tiles: int


class ToolStatus(Model):
    available: bool
    detail: str | None = None


class ModelStatus(Model):
    present: bool
    path: str | None = None
    size_bytes: int | None = None


class SystemInfo(Model):
    version: str
    disk_free_bytes: int
    disk_total_bytes: int
    data_dir: str
    models_dir: str
    tools: dict[str, ToolStatus] = Field(default_factory=dict)
    models: dict[str, ModelStatus] = Field(default_factory=dict)


class ProcessRequest(Model):
    stages: list[StageName] | None = None
    force: bool = False


class ScoreOverridesPatch(Model):
    """A partial :class:`ScoreOverrides` (TypeScript: ``Partial<ScoreOverrides>``): only the fields sent change.

    Omitted fields keep their saved value.  ``null`` is accepted only where ``ScoreOverrides``
    allows it (``key`` and ``beats_per_bar``: "no override"); unknown fields are rejected.
    """

    tempo_multiplier: Literal[0.5, 1, 2] | None = None
    downbeat_shift: int | None = None
    beats_per_bar: int | None = None
    key: KeyOverride | None = None
    chord_edits: list[ChordEdit] | None = None
    lyric_edits: list[LyricEdit] | None = None

    @model_validator(mode="after")
    def _null_only_where_allowed(self) -> ScoreOverridesPatch:
        for name in ("tempo_multiplier", "downbeat_shift", "chord_edits", "lyric_edits"):
            if name in self.model_fields_set and getattr(self, name) is None:
                raise ValueError(f"{name} cannot be null (leave it out to keep the saved value)")
        return self

    def apply_to(self, base: ScoreOverrides) -> ScoreOverrides:
        """``base`` with the fields that were sent replaced."""
        return ScoreOverrides.model_validate({**base.model_dump(), **self.model_dump(include=self.model_fields_set)})


class SongPatch(Model):
    title: str | None = None
    artist: str | None = None
    options: SongOptions | None = None
    overrides: ScoreOverridesPatch | None = None


class StageEvent(Model):
    type: Literal["stage"] = "stage"
    song_id: str
    stage: StageName
    state: StageState


class SongEvent(Model):
    type: Literal["song"] = "song"
    song: Song


class SongDeletedEvent(Model):
    type: Literal["deleted"] = "deleted"
    song_id: str
