"""Command line (spec §3.2)::

    python -m overtone_vocals setup  --out DIR [--quality fast|best|all] [--models-dir DIR]
    python -m overtone_vocals melody --out DIR --input stems/vocals.wav [--device auto|mps|cpu]
    python -m overtone_vocals lyrics --out DIR --input stems/vocals.wav [--mix audio.wav] [--language en]
                                     [--source auto|vocals|mix|blend] [--blend-db 12] [--no-download]
                                     [--device auto|mps|cpu] [--models-dir DIR]

stdout carries JSON Lines events only (progress, log, result, error); diagnostics and
tracebacks go to stderr.  Exit codes: 0 ok, 1 unexpected failure, 2 bad arguments,
3 unreadable input audio, 4 model weights unavailable, 5 compute device unavailable,
130/143 interrupted/terminated.
"""

from __future__ import annotations

import argparse
import signal
import sys
import time
import traceback
from pathlib import Path

from . import __version__
from .protocol import Protocol, claim_stdout, eprint

EXIT_FAILURE, EXIT_USAGE, EXIT_INPUT, EXIT_MODEL, EXIT_DEVICE = 1, 2, 3, 4, 5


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
    p = _Parser(prog="python -m overtone_vocals", description="Overtone vocals tool: melody and lyrics")
    p.add_argument("--version", action="version", version=f"overtone-vocals {__version__}")
    sub = p.add_subparsers(dest="command", parser_class=_Parser)

    def common(sp: argparse.ArgumentParser) -> None:
        sp.add_argument("--out", required=True, type=Path, help="output folder (created if missing)")
        sp.add_argument("--models-dir", type=Path, default=None,
                        help="model root (default: $OVERTONE_MODELS_DIR); Whisper goes to <root>/hf/hub")
        sp.add_argument("--device", default="auto", choices=["auto", "mps", "cpu"],
                        help="compute device for Whisper (SwiftF0 always runs on the CPU)")

    s = sub.add_parser("setup", help="download and verify the model weights (idempotent)")
    common(s)
    s.add_argument("--quality", default="all", choices=["fast", "best", "all"],
                   help="accepted for the common contract; both qualities use the same models")

    m = sub.add_parser("melody", help="vocal F0 track and notes -> melody.json")
    common(m)
    m.add_argument("--input", required=True, type=Path, help="the vocals stem (stems/vocals.wav)")

    ly = sub.add_parser("lyrics", help="lyrics with word timestamps -> lyrics.json")
    common(ly)
    ly.add_argument("--input", required=True, type=Path, help="the vocals stem (stems/vocals.wav)")
    ly.add_argument("--mix", type=Path, default=None, help="the full mix (audio.wav)")
    ly.add_argument("--language", default=None, help="language code such as en (default: detect)")
    ly.add_argument("--source", default="auto", choices=["auto", "vocals", "mix", "blend"],
                    help="audio to transcribe inside the sung regions (auto: blend when --mix is given, "
                         "else the vocals stem)")
    ly.add_argument("--blend-db", type=float, default=12.0,
                    help="blend: how far the accompaniment is turned down, in dB (default 12)")
    ly.add_argument("--no-download", action="store_true", help="fail instead of downloading missing weights")
    return p


def _install_signal_handlers() -> None:
    def on_term(signum, frame):  # noqa: ARG001
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, on_term)


def cmd_setup(args: argparse.Namespace, proto: Protocol) -> list[str]:
    from . import models

    started = time.monotonic()
    root = models.models_root(args.models_dir)
    proto.progress(0.0, "Checking SwiftF0", force=True)
    check = models.check_swift_f0()
    proto.log(f"SwiftF0 ok: a 220 Hz test tone read as {check.hz:.1f} Hz (confidence {check.confidence:.2f}); "
              f"the model ships inside the swift-f0 package ({models_short_path()})")

    proto.progress(0.05, "Whisper large-v3-turbo", force=True)
    path = models.ensure_whisper(root, lambda p, m: proto.progress(0.05 + 0.75 * p, m), allow_download=True)
    models.verify_whisper(root, path, lambda p, m: proto.progress(0.8 + 0.15 * p, m))
    proto.log(f"Whisper weights verified: {path}")

    proto.progress(0.95, "Loading Whisper once", force=True)
    import mlx.core as mx
    from mlx_whisper.load_models import load_model

    t = time.monotonic()
    model = load_model(str(path), dtype=mx.float16)
    proto.log(f"Whisper loads ({model.dims.n_text_layer} decoder layers, {model.dims.n_mels} mel bins) "
              f"in {time.monotonic() - t:.1f} s; setup took {time.monotonic() - started:.1f} s")
    proto.progress(1.0, "Models ready", force=True)
    return [str(path)]


def models_short_path() -> str:
    from . import f0

    p = Path(f0.model_path())
    return f"{p.parent.name}/{p.name}"


def cmd_melody(args: argparse.Namespace, proto: Protocol) -> list[str]:
    from . import melody

    return melody.run(args.input, args.out, proto, device=args.device)


def cmd_lyrics(args: argparse.Namespace, proto: Protocol) -> list[str]:
    from . import lyrics, models

    opts = lyrics.LyricsOptions(language=args.language, source=args.source, blend_db=args.blend_db,
                                device=args.device, allow_download=not args.no_download)
    return lyrics.run(args.input, args.mix, args.out, proto, opts, models.models_root(args.models_dir))


COMMANDS = {"setup": cmd_setup, "melody": cmd_melody, "lyrics": cmd_lyrics}


def main(argv: list[str] | None = None) -> int:
    proto = claim_stdout()
    _install_signal_handlers()
    try:
        args = build_parser().parse_args(argv)
        if not args.command:
            raise UsageError("a command is required: setup, melody or lyrics")
        if getattr(args, "source", None) in ("mix", "blend") and not args.mix:
            raise UsageError(f"--source {args.source} needs --mix")
        if args.command == "lyrics" and args.language:
            from .lyrics import normalize_language

            try:
                normalize_language(args.language)
            except ValueError as exc:
                raise UsageError(str(exc)) from exc
        blend_db = getattr(args, "blend_db", 0.0)
        if not (0.0 <= blend_db < float("inf")):  # also refuses nan, which would make the audio NaN
            raise UsageError("--blend-db must be a number >= 0")
    except UsageError as exc:
        proto.error(f"usage: {exc}")
        return EXIT_USAGE
    except SystemExit as exc:  # --help / --version
        return int(exc.code or 0)

    from .audio import AudioError
    from .models import ModelError

    eprint(f"overtone-vocals {__version__}: {args.command} {' '.join(sys.argv[2:] if argv is None else argv[1:])}")
    try:
        args.out.mkdir(parents=True, exist_ok=True)
        files = COMMANDS[args.command](args, proto)
    except AudioError as exc:
        proto.error(str(exc))
        return EXIT_INPUT
    except ModelError as exc:
        proto.error(str(exc))
        return EXIT_MODEL
    except KeyboardInterrupt:
        proto.error("interrupted")
        return 130
    except SystemExit as exc:
        code = int(exc.code or 0)
        if code:
            proto.error("terminated" if code == 143 else f"exited with code {code}")
        return code
    except RuntimeError as exc:
        traceback.print_exc()
        msg = str(exc) or exc.__class__.__name__
        device_problem = "Metal" in msg or "--device" in msg
        proto.error(msg)
        return EXIT_DEVICE if device_problem else EXIT_FAILURE
    except Exception as exc:  # noqa: BLE001 - every failure must become an error event
        traceback.print_exc()
        proto.error(f"{exc.__class__.__name__}: {exc}")
        return EXIT_FAILURE
    proto.result(files)
    return 0


if __name__ == "__main__":
    sys.exit(main())
