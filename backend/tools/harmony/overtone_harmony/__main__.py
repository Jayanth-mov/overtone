"""Command line (spec §3.2)::

    python -m overtone_harmony setup  --out DIR [--quality fast|best] [--models-dir DIR]
    python -m overtone_harmony chords --out DIR --input audio.wav [--stems-dir stems] [--beats beats.json]
                                      [--model ismir2019|btc] [--source auto|mix|stems|both] [--device auto|mps|cpu]
    python -m overtone_harmony key    --out DIR --input audio.wav [--chords chords.json]

stdout carries JSON Lines events only (see events.py); diagnostics go to stderr.
"""

from __future__ import annotations

import argparse
import os
import sys
import time
import traceback
from pathlib import Path

from . import __version__, audio, chords, keyfind, weights
from .events import EventStream


def resolve_device(requested: str) -> str:
    if requested == "cpu":
        return "cpu"
    import torch

    mps = torch.backends.mps.is_available()
    if requested == "mps" and not mps:
        raise RuntimeError("--device mps requested but Metal (MPS) is not available")
    return "mps" if mps else "cpu"


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--out", required=True, help="folder for the result file(s)")
    common.add_argument("--device", choices=["auto", "mps", "cpu"], default="auto")
    common.add_argument("--models-dir", default=str(weights.default_models_dir()),
                        help="model weights root (default: $OVERTONE_MODELS_DIR)")

    parser = argparse.ArgumentParser(prog="python -m overtone_harmony", description="Overtone harmony tool")
    parser.add_argument("--version", action="version", version=__version__)
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("setup", parents=[common], help="download and verify the chord model weights")
    p.add_argument("--quality", choices=["fast", "best"], default="best",
                   help="accepted for the common contract; both chord models are small and always installed")

    p = sub.add_parser("chords", parents=[common], help="chord recognition -> chords.json")
    p.add_argument("--input", required=True, help="audio file (the song's audio.wav)")
    p.add_argument("--stems-dir", help="folder with separated stems (<stem>.wav)")
    p.add_argument("--beats", help="beats.json; chords then change only on beats")
    p.add_argument("--model", choices=list(weights.MODEL_NAMES), default=chords.DEFAULT_MODEL)
    p.add_argument("--source", choices=list(audio.SOURCES), default="auto",
                   help="mix, the harmonic stems (bass+guitar+piano+other), both averaged, or auto")

    p = sub.add_parser("key", parents=[common], help="global key estimation -> key.json")
    p.add_argument("--input", required=True, help="audio file (the song's audio.wav)")
    p.add_argument("--chords", help="chords.json, adds chord evidence")
    return parser


def run_setup(args, events: EventStream) -> list[str]:
    models_dir = Path(args.models_dir)
    files = list(weights.WEIGHTS)
    total = sum(w.size for w in files)
    done = 0
    last_emit = 0.0
    paths: list[str] = []
    events.progress(0.0, "Checking chord model weights")
    for wf in files:
        dest = weights.weight_path(models_dir, wf)
        if weights.is_valid(dest, wf):
            events.log(f"{wf.model}/{wf.name}: present, SHA-256 verified")
        else:
            events.log(f"{wf.model}/{wf.name}: downloading {wf.size / 1e6:.1f} MB")
            base = done

            def on_bytes(n: int, _wf=wf) -> None:
                nonlocal done, last_emit
                done += n
                now = time.monotonic()
                if now - last_emit >= 0.25:  # at most four progress events per second
                    last_emit = now
                    events.progress(0.95 * min(done, base + _wf.size) / total, f"Downloading {_wf.model} weights")

            weights.download(wf, dest, on_bytes)
            done = base
        done += wf.size
        events.progress(0.95 * done / total, f"{wf.model} weights ready")
        paths.append(str(dest))
    # Load each model once so a broken environment is reported now rather than mid-pipeline.
    events.progress(0.96, "Testing the chord models")
    _self_test(models_dir, events)
    events.progress(1.0, "Chord model weights ready")
    return paths


SELF_TEST_ROOTS = (0, 7)  # the self-test plays C major, then G major


def _self_test(models_dir: Path, events: EventStream) -> None:
    """Run both models on 6 s of synthetic C major / G major chords and check they hear C, then G.

    A broken environment (an incompatible library version, a weight file that has the right size
    but wrong content) usually still produces finite numbers, so the chord roots are checked too.
    """
    import numpy as np

    from . import harte, models

    sr = models.SAMPLE_RATE
    t = np.arange(3 * sr) / sr
    env = np.exp(-0.8 * t)
    parts = []
    for chord in ((48, 60, 64, 67), (43, 59, 62, 67)):  # C major, then G major
        y = np.zeros_like(t)
        for midi in chord:
            f0 = 440.0 * 2 ** ((midi - 69) / 12)
            y += sum(0.5**h * np.sin(2 * np.pi * f0 * (h + 1) * t) for h in range(6))
        parts.append(env * y)
    y = (0.2 * np.concatenate(parts) / np.max(np.abs(np.concatenate(parts)))).astype(np.float32)
    heard, problems = [], []
    for name in weights.MODEL_NAMES:
        paths = weights.require(models_dir, name)
        scores = models.ismir2019_scores(y, paths, "cpu") if name == "ismir2019" else models.btc_scores(y, paths[0], "cpu")
        if not (scores.loglik.shape[0] > 0 and np.all(np.isfinite(scores.loglik))):
            raise RuntimeError(f"{name} chord model produced invalid output in the self-test")
        half = len(scores.times) // 2
        # The middle 70 % of each chord: away from the onsets and from the change.
        spans = [(round(0.15 * half), round(0.85 * half)), (half + round(0.15 * half), half + round(0.85 * half))]
        tops = [scores.labels[int(np.argmax(scores.logpost[a:b].mean(axis=0)))] for a, b in spans]
        heard.append(f"{name} -> {tops[0]}, {tops[1]}")
        parsed = [harte.parse(label) for label in tops]
        if tuple(p.root if p is not None else None for p in parsed) != SELF_TEST_ROOTS:
            problems.append(f"{name} heard {tops[0]}, {tops[1]}")
    events.log("self-test on synthetic C major, G major chords: " + "; ".join(heard))
    if problems:
        raise RuntimeError("chord model self-test failed (expected C, then G): " + "; ".join(problems)
                           + ". The environment or the weights are broken: re-run `uv sync` and setup.")


def main(argv: list[str] | None = None) -> int:
    events = EventStream()
    try:
        args = build_parser().parse_args(argv)
    except SystemExit as exc:  # argparse already printed usage to stderr
        if exc.code not in (0, None):
            events.error("invalid command line (see the log for usage)")
        return int(exc.code or 0)
    os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
    started = time.monotonic()
    events.progress(0.0, "Starting")  # before the slow torch/librosa imports, so the runner sees us alive
    try:
        if args.command == "setup":
            files = run_setup(args, events)
        elif args.command == "chords":
            args.device = resolve_device(args.device)
            files = chords.run(args, events)
        elif args.command == "key":
            files = keyfind.run(args, events)
        else:  # pragma: no cover - argparse enforces the choices
            raise ValueError(f"unknown command {args.command}")
    except KeyboardInterrupt:
        events.error("interrupted")
        return 130
    except Exception as exc:  # noqa: BLE001 - every failure must become an error event
        traceback.print_exc(file=sys.stderr)
        expected = (weights.WeightsMissing, chords.InputError, audio.AudioError, FileNotFoundError)
        events.error(str(exc) if isinstance(exc, expected) else f"{type(exc).__name__}: {exc}")
        return 1
    print(f"[harmony] {args.command} finished in {time.monotonic() - started:.1f} s", file=sys.stderr)
    events.result(files)
    return 0


if __name__ == "__main__":
    sys.exit(main())
