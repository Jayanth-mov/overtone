"""Overtone ``notes`` tool (docs/spec.md §3.2-3.3).

    python -m overtone_notes setup --out DIR [--quality fast|best] [--models-dir DIR]
    python -m overtone_notes transcribe --out DIR --input STEM.wav --part piano|guitar|bass|other
                                        [--device auto|mps|cpu] [--models-dir DIR]
                                        [--engine auto|transkun|basic-pitch]

stdout carries JSON Lines protocol events only; stderr is a free-form log.  Exit codes:
0 success, 2 bad arguments or unusable input, 1 anything else (an ``error`` event is always
emitted first).
"""

from __future__ import annotations

import time

_STARTED = time.perf_counter()  # elapsed_s in the result counts imports too

import argparse  # noqa: E402
import json  # noqa: E402
import os  # noqa: E402
import sys  # noqa: E402
import traceback  # noqa: E402
from pathlib import Path  # noqa: E402

from . import __version__  # noqa: E402
from .protocol import Emitter, ProgressRange, claim_stdout  # noqa: E402


class UsageError(Exception):
    pass


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # type: ignore[override]
        raise UsageError(f"{self.prog}: {message}")


def build_parser() -> argparse.ArgumentParser:
    from .parts import ENGINES, PART_NAMES

    parser = _Parser(prog="python -m overtone_notes", description="Instrument note transcription for Overtone.")
    sub = parser.add_subparsers(dest="command", required=True, parser_class=_Parser)

    def common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--out", required=True, type=Path, help="output folder (created if missing)")
        p.add_argument("--device", default="auto", choices=["auto", "mps", "cpu"],
                       help="PyTorch device for Transkun (default: auto = Apple GPU if usable)")
        p.add_argument("--models-dir", type=Path, default=None,
                       help="model folder (default: $OVERTONE_MODELS_DIR); weights live in <dir>/notes/")

    p_setup = sub.add_parser("setup", help="install and verify the model weights in <models-dir>/notes/")
    common(p_setup)
    p_setup.add_argument("--quality", default="best", choices=["fast", "best", "all"],
                         help="accepted for the common tool contract; notes uses the same models for every quality")

    p_tr = sub.add_parser("transcribe", help="transcribe one stem to notes.<part>.json")
    common(p_tr)
    p_tr.add_argument("--input", required=True, type=Path, help="stem audio (WAV/FLAC/AIFF/OGG/MP3)")
    p_tr.add_argument("--part", required=True, choices=list(PART_NAMES), help="which part the stem holds")
    p_tr.add_argument("--engine", default="auto", choices=["auto", *ENGINES],
                      help="override the model (default: Transkun for piano, Basic Pitch otherwise)")
    return parser


def _models_dir(args: argparse.Namespace) -> Path | None:
    from .weights import default_models_dir

    return args.models_dir if args.models_dir is not None else default_models_dir()


def _write_json_atomic(path: Path, doc: dict) -> None:
    tmp = path.with_name(f".{path.name}.partial")
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            fh.write("\n")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)  # only still there when writing failed


def cmd_setup(args: argparse.Namespace, emit: Emitter) -> int:
    from . import weights
    from .basicpitch import WINDOW_SAMPLES, BasicPitchModel
    from .piano import TranskunModel

    models_dir = _models_dir(args)
    if models_dir is None:
        raise UsageError("no models folder: pass --models-dir or set OVERTONE_MODELS_DIR (scripts/env.sh does)")
    emit.log(f"notes uses the same models for every quality (requested: {args.quality}).", "info")
    emit.progress(0.0, "Checking model files", force=True)

    def on_file(i: int, n: int, wf: weights.WeightFile, copied: bool) -> None:
        state = "installed" if copied else "already present"
        emit.log(f"{wf.label}: {state} ({weights.models_copy(wf, models_dir)})", "info")
        emit.progress(0.6 * i / n, f"{wf.label}: {state}")

    files = weights.install_all(models_dir, on_file)
    emit.progress(0.65, "Verifying that Transkun v2 loads", force=True)
    TranskunModel(weights.models_copy(weights.TRANSKUN_WEIGHTS, models_dir),
                  weights.models_copy(weights.TRANSKUN_CONF, models_dir), "cpu", log=emit.log)
    emit.progress(0.85, "Verifying that Basic Pitch runs", force=True)
    import numpy as np

    BasicPitchModel(weights.models_copy(weights.BASIC_PITCH_ONNX, models_dir)).predict(
        np.zeros(WINDOW_SAMPLES, dtype=np.float32))
    emit.progress(1.0, "Models ready", force=True)
    emit.result([str(p) for p in files])
    return 0


def cmd_transcribe(args: argparse.Namespace, emit: Emitter) -> int:
    from .audio import load_audio
    from .transcribe import notes_document, transcribe_audio

    out_dir: Path = args.out
    out_dir.mkdir(parents=True, exist_ok=True)
    emit.progress(0.0, f"Reading {args.input.name}", force=True)
    audio = load_audio(args.input)
    emit.log(f"{args.input.name}: {audio.duration_s:.2f} s, {audio.sample_rate} Hz, {audio.channels} channel(s); "
             f"part {args.part}", "info")
    outcome = transcribe_audio(audio, args.part, engine=args.engine, device=args.device,
                               models_dir=_models_dir(args), progress=ProgressRange(emit, 0.02, 0.97), log=emit.log)
    elapsed = time.perf_counter() - _STARTED
    doc = notes_document(outcome, __version__, elapsed)
    path = (out_dir / f"notes.{args.part}.json").resolve()
    _write_json_atomic(path, doc)
    if outcome.notes:
        lo = min(n.midi for n in outcome.notes)
        hi = max(n.midi for n in outcome.notes)
        span = f", MIDI {lo}-{hi}"
    else:
        span = ""
    emit.log(f"{len(outcome.notes)} notes{span}, {len(outcome.pedal)} pedal spans; {outcome.model} on "
             f"{outcome.device}; {elapsed:.1f} s total ({audio.duration_s / max(elapsed, 1e-6):.1f}x real time).",
             "info")
    emit.progress(1.0, f"{len(outcome.notes)} {args.part} notes", force=True)
    emit.result([str(path)])
    return 0


def main(argv: list[str] | None = None) -> int:
    stream = claim_stdout()
    # No stderr echo: the job runner writes every log/error event into logs/notes.log itself,
    # next to stderr, so an echo would print each line twice there.
    emit = Emitter(stream, echo_stderr=False)
    try:
        args = build_parser().parse_args(argv)
    except UsageError as exc:
        emit.error(str(exc))
        return 2
    except SystemExit as exc:  # --help
        return int(exc.code or 0) if isinstance(exc.code, int) else 0

    from .audio import AudioError
    from .weights import WeightsError

    try:
        if args.command == "setup":
            return cmd_setup(args, emit)
        return cmd_transcribe(args, emit)
    except (UsageError, AudioError) as exc:
        emit.error(str(exc))
        return 2
    except WeightsError as exc:
        emit.error(f"model files: {exc}")
        return 1
    except KeyboardInterrupt:
        emit.error("interrupted")
        return 130
    except Exception as exc:
        traceback.print_exc(file=sys.stderr)
        emit.error(f"{type(exc).__name__}: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
