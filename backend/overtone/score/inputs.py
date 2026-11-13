"""Loading tool outputs for the score builder.

Each ``analysis/*.json`` file is validated against ``schema.py``. A file that
does not validate is not thrown away: unknown keys and individually invalid
list items are dropped and the rest is used, with a warning, so one bad chord
or an extra field from a newer tool never empties the score. Missing files are
normal while the pipeline runs; they only produce a warning when their stage
claims to be done (or failed).
"""

from __future__ import annotations

import json
import math
import types
import typing
import wave
from dataclasses import dataclass, field
from pathlib import Path

from pydantic import BaseModel, ValidationError

from ..schema import (BeatsFile, ChordsFile, KeyFile, LyricsFile, MelodyFile, NotesFile, SectionsFile,
                      SeparationFile, Song, ToolInfo)

# name -> (relative path, model, pipeline stage, what is lost without it)
ANALYSIS_FILES: dict[str, tuple[str, type[BaseModel], str, str]] = {
    "beats": ("analysis/beats.json", BeatsFile, "rhythm", "the beat grid"),
    "sections": ("analysis/sections.json", SectionsFile, "rhythm", "sections"),
    "chords": ("analysis/chords.json", ChordsFile, "harmony", "chords"),
    "key": ("analysis/key.json", KeyFile, "harmony", "the detected key"),
    "melody": ("analysis/melody.json", MelodyFile, "melody", "the vocal melody"),
    "lyrics": ("analysis/lyrics.json", LyricsFile, "lyrics", "lyrics"),
}
STAGE_TITLES = {"rhythm": "Beat tracking", "harmony": "Chord detection", "melody": "Melody transcription",
                "lyrics": "Lyrics transcription", "notes": "Instrument transcription", "separate": "Stem separation"}


@dataclass
class Inputs:
    beats: BeatsFile | None = None
    sections: SectionsFile | None = None
    chords: ChordsFile | None = None
    key: KeyFile | None = None
    melody: MelodyFile | None = None
    lyrics: LyricsFile | None = None
    notes: dict[str, NotesFile] = field(default_factory=dict)
    separation: SeparationFile | None = None
    warnings: list[str] = field(default_factory=list)


def _model_arg(ann: typing.Any) -> type[BaseModel] | None:
    if isinstance(ann, type) and issubclass(ann, BaseModel):
        return ann
    origin = typing.get_origin(ann)
    if origin in (typing.Union, types.UnionType):
        for a in typing.get_args(ann):
            m = _model_arg(a)
            if m is not None:
                return m
    return None


def _lenient(cls: type[BaseModel], data: typing.Any, dropped: list[int]) -> dict:
    """Keep only known fields; validate list items one by one and drop bad ones."""
    if not isinstance(data, dict):
        raise ValueError(f"expected an object for {cls.__name__}")
    out: dict[str, typing.Any] = {}
    for name, f in cls.model_fields.items():
        if name not in data:
            continue
        value, ann = data[name], f.annotation
        sub = _model_arg(ann)
        if sub is not None and isinstance(value, dict):
            out[name] = _lenient(sub, value, dropped)
            continue
        if typing.get_origin(ann) is list and isinstance(value, list):
            args = typing.get_args(ann)
            item_cls = _model_arg(args[0]) if args else None
            if item_cls is not None:
                items = []
                for v in value:
                    try:
                        items.append(item_cls.model_validate(_lenient(item_cls, v, dropped)))
                    except (ValidationError, ValueError):
                        dropped[0] += 1
                out[name] = items
                continue
        out[name] = value
    return out


def _placeholder_tool() -> dict:
    return ToolInfo(name="unknown", version="", model="unknown", device="", elapsed_s=0.0).model_dump()


def load_model(path: Path, cls: type[BaseModel], warnings: list[str]):
    rel = f"{path.parent.name}/{path.name}"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        warnings.append(f"Could not read {rel}: {exc.__class__.__name__}; ignored it.")
        return None
    try:
        return cls.model_validate(data)
    except ValidationError as exc:
        dropped = [0]
        try:
            cleaned = _lenient(cls, data, dropped)
            if "tool" in cls.model_fields and not isinstance(cleaned.get("tool"), dict):
                cleaned["tool"] = _placeholder_tool()
            obj = cls.model_validate(cleaned)
        except (ValidationError, ValueError):
            errors = exc.errors()
            where = ".".join(str(p) for p in errors[0]["loc"]) if errors else "?"
            msg = errors[0]["msg"] if errors else "invalid"
            warnings.append(f"{rel} does not match the schema ({where}: {msg}); ignored it.")
            return None
        detail = f"; dropped {dropped[0]} invalid entries" if dropped[0] else ""
        warnings.append(f"{rel} does not fully match the schema{detail}; used the rest.")
        return obj


def _stage_warning(song: Song, stage: str, what: str, rel: str) -> str | None:
    state = song.stages.get(stage)  # type: ignore[call-overload]
    if state is None:
        return None
    title = STAGE_TITLES.get(stage, stage)
    if state.status == "error":
        reason = f": {state.error}" if state.error else ""
        return f"{title} failed{reason}; {what} missing."
    if state.status == "done":
        return f"{rel} is missing although {title.lower()} finished; {what} missing."
    return None


def load_inputs(song_dir: Path, song: Song) -> Inputs:
    inp = Inputs()
    for name, (rel, cls, stage, what) in ANALYSIS_FILES.items():
        path = song_dir / rel
        if not path.is_file():
            msg = _stage_warning(song, stage, what, rel)
            if msg and msg not in inp.warnings:
                inp.warnings.append(msg)
            continue
        setattr(inp, name, load_model(path, cls, inp.warnings))
    analysis = song_dir / "analysis"
    if analysis.is_dir():
        for path in sorted(analysis.glob("notes.*.json")):
            if path.name.startswith("._") or not path.is_file():
                continue  # macOS AppleDouble files on exFAT
            nf = load_model(path, NotesFile, inp.warnings)
            if nf is None:
                continue
            file_part = path.name[len("notes."):-len(".json")]
            part = (nf.part or file_part).strip().lower() or file_part
            inp.notes[part] = nf
    if not inp.notes:
        msg = _stage_warning(song, "notes", "instrument parts", "analysis/notes.<part>.json")
        if msg:
            inp.warnings.append(msg)
    sep = song_dir / "stems" / "separation.json"
    if sep.is_file():
        inp.separation = load_model(sep, SeparationFile, inp.warnings)
    return inp


def audio_duration(song_dir: Path) -> float:
    """Duration of audio.wav from its header (0 when unreadable)."""
    path = song_dir / "audio.wav"
    if not path.is_file():
        return 0.0
    try:
        with wave.open(str(path), "rb") as w:
            rate = w.getframerate()
            return w.getnframes() / rate if rate else 0.0
    except (wave.Error, OSError, EOFError):
        return 0.0


def song_duration(song_dir: Path, song: Song, inp: Inputs) -> float:
    """Best known duration: the song record, else audio.wav, else the stems, else the last event."""
    if song.duration_s and math.isfinite(song.duration_s) and song.duration_s > 0:
        return float(song.duration_s)
    d = audio_duration(song_dir)
    if d > 0:
        return d
    if inp.separation and inp.separation.sample_rate > 0 and inp.separation.num_samples > 0:
        return inp.separation.num_samples / inp.separation.sample_rate
    ends: list[float] = []
    if inp.beats and inp.beats.beats:
        ends.append(max(inp.beats.beats))
    if inp.chords and inp.chords.chords:
        ends.append(max(c.end for c in inp.chords.chords))
    if inp.melody and inp.melody.notes:
        ends.append(max(n.end for n in inp.melody.notes))
    if inp.lyrics and inp.lyrics.segments:
        ends.append(max(s.end for s in inp.lyrics.segments))
    for nf in inp.notes.values():
        if nf.notes:
            ends.append(max(n.end for n in nf.notes))
    finite = [e for e in ends if math.isfinite(e)]
    return max(finite) if finite else 0.0


def tool_sources(inp: Inputs) -> dict[str, str]:
    """stage -> model name(s), for Score.sources."""

    def model(t: ToolInfo | None) -> str | None:
        if t is None:
            return None
        return t.model or t.name or None

    sources: dict[str, str] = {}

    def add(stage: str, *names: str | None) -> None:
        distinct = list(dict.fromkeys(n for n in names if n))
        if distinct:
            sources[stage] = " + ".join(distinct)

    add("rhythm", model(inp.beats.tool) if inp.beats else None, model(inp.sections.tool) if inp.sections else None)
    add("separate", model(inp.separation.tool) if inp.separation else None)
    add("harmony", model(inp.chords.tool) if inp.chords else None, model(inp.key.tool) if inp.key else None)
    add("melody", model(inp.melody.tool) if inp.melody else None)
    add("lyrics", model(inp.lyrics.tool) if inp.lyrics else None)
    by_part = {p: model(nf.tool) for p, nf in inp.notes.items()}
    distinct = set(v for v in by_part.values() if v)
    if len(distinct) == 1:
        sources["notes"] = distinct.pop()
    elif distinct:
        sources["notes"] = ", ".join(f"{p}: {m}" for p, m in by_part.items() if m)
    return sources
