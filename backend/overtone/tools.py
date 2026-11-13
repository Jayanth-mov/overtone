"""Tool registry: which ML tool runs each pipeline stage, and how (spec §3.1, §3.2).

Every tool is an isolated uv project in ``backend/tools/<tool>/`` and is invoked as::

    scripts/mlrun uv run --project backend/tools/<tool> python -m overtone_<tool> <command> --out <dir> [options]

``scripts/mlrun`` holds the machine-wide one-model-at-a-time lock; commands that load no model
(:data:`LOCK_FREE_COMMANDS`, a per-step property: :attr:`Step.locked`) run without it.  ``--out`` is a private
staging folder; the job runner validates the result files against ``schema.py`` and only
then moves them into the song folder, so a crashed or cancelled tool never leaves partial
results behind.  Common options (``--device``, ``--models-dir``) are left at their defaults,
which the contract defines as ``auto`` and ``$OVERTONE_MODELS_DIR`` (set in the tool's env).
"""

from __future__ import annotations

import sys
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from pydantic import BaseModel, ValidationError

from .config import Settings
from .library import SongPaths
from .schema import (
    BeatsFile,
    ChordsFile,
    KeyFile,
    LyricsFile,
    MelodyFile,
    NotesFile,
    SectionsFile,
    SeparationFile,
    Song,
    StageName,
    ToolStatus,
)
from .util import loads_strict

TOOL_NAMES: tuple[str, ...] = ("separate", "rhythm", "harmony", "vocals", "notes")

STAGE_TOOL: dict[StageName, str] = {
    "rhythm": "rhythm",
    "separate": "separate",
    "harmony": "harmony",
    "melody": "vocals",
    "lyrics": "vocals",
    "notes": "notes",
}
TOOL_STAGES: frozenset[StageName] = frozenset(STAGE_TOOL)
CORE_STAGES: frozenset[StageName] = frozenset({"ingest", "score"})
NOTE_PARTS: tuple[str, ...] = ("piano", "guitar", "bass")

# Raw tool outputs served by GET /songs/{id}/analysis/{name}, with their schema.
ANALYSIS_SCHEMAS: dict[str, type[BaseModel]] = {
    "beats": BeatsFile,
    "sections": SectionsFile,
    "chords": ChordsFile,
    "key": KeyFile,
    "melody": MelodyFile,
    "lyrics": LyricsFile,
}

# Per invocation: (base seconds, seconds per second of audio), multiplied by
# Settings.timeout_scale.  The clock starts at the tool's first output line, so time spent
# waiting for the machine-wide ML lock or syncing the environment does not count (that phase
# has its own, longer Settings.startup_timeout_s).
TIMEOUTS: dict[tuple[str, str], tuple[float, float]] = {
    ("separate", "separate"): (900.0, 15.0),
    ("rhythm", "beats"): (300.0, 2.0),
    ("rhythm", "sections"): (300.0, 2.0),
    ("harmony", "chords"): (300.0, 4.0),
    ("harmony", "key"): (300.0, 2.0),
    ("vocals", "melody"): (300.0, 3.0),
    ("vocals", "lyrics"): (600.0, 8.0),
    ("notes", "transcribe"): (300.0, 8.0),
}

# Commands that load no model (plain DSP on the CPU, a few seconds): they run without the
# machine-wide ML lock, so they never wait in its queue behind a model that runs for minutes.
# Every other command, `setup` included, holds the lock.
LOCK_FREE_COMMANDS: frozenset[tuple[str, str]] = frozenset({
    ("rhythm", "sections"),  # beat-synchronous chroma/MFCC + spectral clustering (numpy/scipy)
    ("harmony", "key"),  # constant-Q chroma + key profiles (librosa)
})


class ToolOutputError(Exception):
    """A tool's result file is missing or does not match the contract."""


@dataclass(frozen=True)
class Output:
    filename: str  # name the tool writes inside --out
    schema: type[BaseModel]
    dest: Path  # final location once validated


@dataclass
class Step:
    """One tool invocation within a stage."""

    stage: StageName
    tool: str
    command: str
    label: str
    outputs: list[Output]
    make_args: Callable[[], list[str]]  # built right before running: inputs may appear in between
    timeout_s: float
    requires: list[Path] = field(default_factory=list)
    separation: bool = False
    # Label of an earlier step in the same stage whose output this one reads (sections reads
    # beats.json, key reads chords.json): whenever that step runs again, this one must too.
    after: str | None = None
    # Holds the machine-wide ML lock (scripts/mlrun) while it runs; False for commands that load no model.
    locked: bool = True

    def is_done(self) -> bool:
        if not all(o.dest.is_file() for o in self.outputs):
            return False
        if self.separation:
            return stems_complete(self.outputs[0].dest)
        return True


@dataclass
class StagePlan:
    stage: StageName
    tool: str
    steps: list[Step]
    skip_reason: str | None = None

    @property
    def outputs(self) -> list[Path]:
        return [o.dest for s in self.steps for o in s.outputs]

    def steps_to_run(self, forced: bool) -> list[Step]:
        """All steps when forced; otherwise the unfinished ones plus every step that reads their output."""
        chosen: list[Step] = []
        labels: set[str] = set()
        for step in self.steps:
            if forced or not step.is_done() or (step.after is not None and step.after in labels):
                chosen.append(step)
                labels.add(step.label)
        return chosen


def read_separation(separation_json: Path) -> SeparationFile | None:
    try:
        return SeparationFile.model_validate(loads_strict(separation_json.read_bytes()))
    except (OSError, ValueError, ValidationError):
        return None


def stems_complete(separation_json: Path) -> bool:
    """True when separation.json is valid and every stem it lists exists.

    Waveform peaks are derived media: the job runner and the API regenerate missing ones in a
    fraction of a second, so a missing peaks file never forces a minutes-long re-separation.
    """
    sep = read_separation(separation_json)
    return sep is not None and bool(sep.stems) and all((separation_json.parent / rel).is_file()
                                                        for rel in sep.stems.values())


def separation_complete(separation_json: Path) -> bool:
    """:func:`stems_complete` plus the waveform peaks of every stem (the stage's full output set)."""
    sep = read_separation(separation_json)
    if sep is None or not stems_complete(separation_json):
        return False
    peaks_dir = separation_json.parent.parent / "peaks"
    return all((peaks_dir / f"{name}.json").is_file() for name in sep.stems)


def validate_file(path: Path, schema: type[BaseModel]) -> BaseModel:
    """Parse ``path`` strictly (no NaN/Infinity) and validate it against ``schema``."""
    try:
        raw = path.read_bytes()
    except FileNotFoundError as exc:
        raise ToolOutputError(f"{path.name} is missing") from exc
    try:
        data = loads_strict(raw)
    except ValueError as exc:
        raise ToolOutputError(f"{path.name} is not valid JSON ({exc})") from exc
    try:
        return schema.model_validate(data)
    except ValidationError as exc:
        problems = "; ".join(
            f"{'.'.join(str(p) for p in err['loc']) or '(root)'}: {err['msg']}" for err in exc.errors()[:3]
        )
        more = f" (+{exc.error_count() - 3} more)" if exc.error_count() > 3 else ""
        raise ToolOutputError(f"{path.name} does not match the {schema.__name__} contract: {problems}{more}") from exc


class ToolRegistry:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    # ------------------------------------------------------------------ discovery

    def project_dir(self, tool: str) -> Path:
        return self.settings.tools_dir / tool

    @staticmethod
    def module(tool: str) -> str:
        return f"overtone_{tool}"

    def package_dir(self, tool: str) -> Path | None:
        """The tool's package folder (flat or ``src/`` layout), if present."""
        root = self.project_dir(tool)
        for candidate in (root / self.module(tool), root / "src" / self.module(tool)):
            if (candidate / "__main__.py").is_file():
                return candidate
        return None

    def status(self, tool: str) -> ToolStatus:
        root = self.project_dir(tool)
        rel = self._display(root)
        if not root.is_dir():
            return ToolStatus(available=False, detail=f"not installed ({rel} is missing)")
        if not (root / "pyproject.toml").is_file():
            return ToolStatus(available=False, detail=f"not installed ({rel}/pyproject.toml is missing)")
        if self.package_dir(tool) is None:
            return ToolStatus(available=False, detail=f"not installed ({self.module(tool)}/__main__.py is missing)")
        if self.settings.tool_launcher == "uv" and not (root / ".venv").is_dir():
            return ToolStatus(available=False, detail="environment not set up (run scripts/setup.sh)")
        return ToolStatus(available=True, detail="ready")

    def _display(self, path: Path) -> str:
        try:
            return str(path.relative_to(self.settings.root))
        except ValueError:
            return str(path)

    # ------------------------------------------------------------------ invocation

    @staticmethod
    def needs_lock(tool: str, command: str) -> bool:
        """Whether ``tool command`` runs a model, and so must hold the machine-wide ML lock."""
        return (tool, command) not in LOCK_FREE_COMMANDS

    def command(self, tool: str, command: str, out_dir: Path, args: list[str], *, locked: bool = True) -> list[str]:
        """The command line for one invocation; ``locked`` wraps it in ``scripts/mlrun`` (when configured)."""
        tail = ["-m", self.module(tool), command, "--out", str(out_dir), *args]
        if self.settings.tool_launcher == "python":
            return [sys.executable, *tail]
        cmd = [self.settings.uv, "run", "--project", str(self.project_dir(tool)), "python", *tail]
        if locked and self.settings.mlrun:
            cmd = [self.settings.mlrun, *cmd]
        return cmd

    def cwd(self, tool: str) -> Path:
        """Run tools from their project folder, so ``-m overtone_<tool>`` resolves even if not installed."""
        pkg = self.package_dir(tool)
        return pkg.parent if pkg is not None else self.project_dir(tool)

    def timeout(self, tool: str, command: str, duration_s: float) -> float:
        base, per_s = TIMEOUTS.get((tool, command), (600.0, 10.0))
        return (base + per_s * max(duration_s, 0.0)) * self.settings.timeout_scale

    # ------------------------------------------------------------------ planning

    def plan(self, stage: StageName, paths: SongPaths, song: Song) -> StagePlan:
        """The invocations for ``stage`` of ``song``, or a reason to skip it."""
        if stage not in STAGE_TOOL:
            raise ValueError(f"{stage} is not a tool stage")
        tool = STAGE_TOOL[stage]
        steps = self._steps(stage, tool, paths, song)
        skip = None
        status = self.status(tool)
        if not paths.audio.is_file():
            skip = "Needs the converted audio (ingest has not completed)"
        elif not status.available:
            skip = f"The {tool} tool is {status.detail}"
        elif stage in ("melody", "lyrics") and not paths.stem("vocals").is_file():
            skip = "Needs the vocals stem (run separation first)"
        elif stage == "notes" and not steps:
            skip = "Needs a piano, guitar or bass stem (run separation first)"
        return StagePlan(stage=stage, tool=tool, steps=steps, skip_reason=skip)

    def _steps(self, stage: StageName, tool: str, paths: SongPaths, song: Song) -> list[Step]:
        audio = paths.audio
        a = paths.analysis
        dur = song.duration_s

        def step(command: str, label: str, outputs: list[Output], make_args: Callable[[], list[str]],
                 requires: list[Path] | None = None, separation: bool = False, after: str | None = None) -> Step:
            return Step(stage=stage, tool=tool, command=command, label=label, outputs=outputs, make_args=make_args,
                        timeout_s=self.timeout(tool, command, dur), requires=[audio, *(requires or [])],
                        separation=separation, after=after, locked=self.needs_lock(tool, command))

        if stage == "rhythm":
            return [
                step("beats", "beats", [Output("beats.json", BeatsFile, a("beats"))],
                     lambda: ["--input", str(audio)]),
                step("sections", "sections", [Output("sections.json", SectionsFile, a("sections"))],
                     lambda: ["--input", str(audio), "--beats", str(a("beats"))], requires=[a("beats")],
                     after="beats"),
            ]
        if stage == "separate":
            quality = song.options.quality
            return [
                step("separate", "stems", [Output("separation.json", SeparationFile, paths.separation)],
                     lambda: ["--input", str(audio), "--quality", quality], separation=True),
            ]
        if stage == "harmony":

            def chord_args() -> list[str]:
                args = ["--input", str(audio)]
                if paths.available_stems():
                    args += ["--stems-dir", str(paths.stems_dir)]
                if a("beats").is_file():
                    args += ["--beats", str(a("beats"))]
                return args

            def key_args() -> list[str]:
                args = ["--input", str(audio)]
                if a("chords").is_file():
                    args += ["--chords", str(a("chords"))]
                return args

            return [
                step("chords", "chords", [Output("chords.json", ChordsFile, a("chords"))], chord_args),
                step("key", "key", [Output("key.json", KeyFile, a("key"))], key_args, after="chords"),
            ]
        vocals = paths.stem("vocals")
        if stage == "melody":
            return [
                step("melody", "melody", [Output("melody.json", MelodyFile, a("melody"))],
                     lambda: ["--input", str(vocals)], requires=[vocals]),
            ]
        if stage == "lyrics":
            language = song.options.language

            def lyric_args() -> list[str]:
                args = ["--input", str(vocals), "--mix", str(audio)]
                if language:
                    args += ["--language", language]
                return args

            return [
                step("lyrics", "lyrics", [Output("lyrics.json", LyricsFile, a("lyrics"))], lyric_args,
                     requires=[vocals]),
            ]
        if stage == "notes":
            steps = []
            for part in NOTE_PARTS:
                stem = paths.stem(part)
                if not stem.is_file():
                    continue
                steps.append(
                    step("transcribe", part, [Output(f"notes.{part}.json", NotesFile, a(f"notes.{part}"))],
                         lambda stem=stem, part=part: ["--input", str(stem), "--part", part], requires=[stem])
                )
            return steps
        raise ValueError(stage)  # pragma: no cover
