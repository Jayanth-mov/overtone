"""Command line (spec §3.2)::

    python -m overtone_separate setup    --out DIR [--quality fast|best|all] [--model ID] [--models-dir DIR]
    python -m overtone_separate separate --out DIR --input audio.wav [--quality fast|best] [--model ID]
                                         [--device auto|mps|cpu] [--precision auto|fp32|fp16]
                                         [--overlap N] [--models-dir DIR] [--no-download]

stdout carries JSON Lines events only; human-readable logs and tracebacks go to stderr.
Exit codes: 0 ok, 1 unexpected failure, 2 bad arguments, 3 unreadable input, 4 model weights
unavailable, 5 compute device unavailable, 6 cannot write the stems (disk full, no permission),
130/143 interrupted/terminated.
"""

from __future__ import annotations

import argparse
import signal
import sys
import traceback
from pathlib import Path

from . import __version__
from .protocol import Emitter, claim_stdout


class UsageError(Exception):
    pass


class _Parser(argparse.ArgumentParser):
    """argparse that raises instead of printing usage and exiting, so errors become events."""

    def error(self, message: str) -> None:  # type: ignore[override]
        raise UsageError(message)

    def exit(self, status: int = 0, message: str | None = None) -> None:  # type: ignore[override]
        if message:
            sys.stderr.write(message)
        raise SystemExit(status)


def build_parser() -> argparse.ArgumentParser:
    p = _Parser(prog="python -m overtone_separate", description="Overtone stem separation tool")
    p.add_argument("--version", action="version", version=f"overtone-separate {__version__}")
    sub = p.add_subparsers(dest="command", parser_class=_Parser)

    def common(sp: argparse.ArgumentParser) -> None:
        sp.add_argument("--out", required=True, type=Path, help="output folder (created if missing)")
        sp.add_argument("--models-dir", type=Path, default=None,
                        help="model root (default: $OVERTONE_MODELS_DIR); weights go to <root>/separation/")
        sp.add_argument("--device", default="auto", choices=["auto", "mps", "cpu"],
                        help="compute device (default: auto = Apple GPU when available)")
        sp.add_argument("--model", default=None, help="override the model: bs_roformer_sw, htdemucs, "
                        "htdemucs_6s or htdemucs_ft")

    s = sub.add_parser("setup", help="download and verify model weights (idempotent)")
    common(s)
    s.add_argument("--quality", default="all", choices=["fast", "best", "all"],
                   help="which preset's weights to install (default: all)")

    sep = sub.add_parser("separate", help="split a song into stems")
    common(sep)
    sep.add_argument("--input", required=True, type=Path, help="audio file (normally audio.wav)")
    sep.add_argument("--quality", default="best", choices=["fast", "best"],
                     help="best: BS-RoFormer SW, 6 stems (default); fast: Demucs htdemucs, 4 stems")
    sep.add_argument("--precision", default="auto", choices=["auto", "fp32", "fp16"],
                     help="auto: float16 for BS-RoFormer on the Apple GPU, float32 otherwise")
    sep.add_argument("--overlap", type=float, default=None,
                     help="BS-RoFormer: predictions per sample (default 2); Demucs: overlap fraction "
                          "(default 0.25)")
    sep.add_argument("--no-download", action="store_true",
                     help="fail instead of downloading missing weights")
    return p


def _install_signal_handlers() -> None:
    def on_term(signum, frame):  # noqa: ARG001
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, on_term)


def main(argv: list[str] | None = None) -> int:
    stream = claim_stdout()
    emitter = Emitter(stream)
    _install_signal_handlers()
    argv = sys.argv[1:] if argv is None else argv

    try:
        args = build_parser().parse_args(argv)
        if not args.command:
            raise UsageError("a command is required: setup or separate")
    except UsageError as exc:
        emitter.error(f"invalid arguments: {exc}")
        return 2
    except SystemExit as exc:  # --help / --version
        return int(exc.code or 0)

    from .separate import OutputError, SeparateOptions, ToolError, run_separate, run_setup

    try:
        if args.out.exists() and not args.out.is_dir():
            raise ToolError(f"--out {args.out} exists and is not a folder", 2)
        try:
            args.out.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise OutputError(f"cannot create the output folder {args.out}: {exc}") from exc
        if args.command == "setup":
            files = run_setup(args.quality, args.model, args.models_dir, emitter)
        else:
            if args.model is None and args.quality not in ("fast", "best"):
                raise ToolError("--quality must be fast or best", 2)
            opts = SeparateOptions(input=args.input, out=args.out, quality=args.quality, model=args.model,
                                   device=args.device, precision=args.precision, overlap=args.overlap,
                                   models_dir=args.models_dir, download=not args.no_download)
            files = run_separate(opts, emitter)
        emitter.result(files)
        return 0
    except ToolError as exc:
        emitter.error(str(exc))
        return exc.exit_code
    except KeyboardInterrupt:
        emitter.error("Interrupted")
        return 130
    except SystemExit as exc:
        code = int(exc.code) if isinstance(exc.code, int) else 1
        emitter.error("Terminated" if code == 128 + signal.SIGTERM else f"Exited ({code})")
        return code
    except Exception as exc:  # noqa: BLE001 - report every failure as a protocol event
        traceback.print_exc(file=sys.stderr)
        message = str(exc).strip().splitlines()[0] if str(exc).strip() else ""
        emitter.error(f"{type(exc).__name__}: {message}" if message else type(exc).__name__)
        return 1
    finally:
        try:
            stream.flush()
        except (OSError, ValueError):
            pass


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
