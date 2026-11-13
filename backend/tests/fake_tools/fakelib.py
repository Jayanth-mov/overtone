"""Fake ML tools for the backend tests.

Each ``<tool>/overtone_<tool>/__main__.py`` calls :func:`main` with its tool name, so the job
runner can launch them exactly like the real tools (``python -m overtone_<tool> <command>
--out <dir> ...``).  They speak the JSON-lines protocol of spec §3.2 and write small,
schema-valid result files.  Standard library only, like a real isolated tool environment.

Behaviour is steered with environment variables:

``FAKE_MODE`` / ``FAKE_MODE_<COMMAND>``
    ``ok`` (default), ``fail`` (error event + exit 3), ``crash`` (traceback, exit 1),
    ``hang`` (progress, then sleep with a child process), ``silent`` (sleep without output),
    ``noresult`` (exit 0 without a result event), ``invalid`` (schema-invalid result),
    ``nan`` (NaN in the result), ``garbage`` (non-JSON stdout lines, still succeeds),
    ``wrongname`` (writes the result under another file name),
    ``linger`` (reports its result, then never exits).
``FAKE_STEMS``            ``6`` (default) or ``4`` stems from ``separate``.
``FAKE_SEPARATE_MODEL``   model name reported by ``separate`` (default ``fake-separate``).
``FAKE_SEPARATE_FORMAT``  ``exact`` (default) or ``wrong`` (48 kHz, wrong length).
``FAKE_BEAT_S``           beat period of ``rhythm beats`` (default 0.5).
``FAKE_LOG``              append one line per invocation (to count runs).
``FAKE_PIDFILE``          write "<pid> <child pid>" when hanging (to check kills).
``FAKE_DELAY``            seconds between progress events (default 0).
``FAKE_START_DELAY``      seconds of silence before the first output (like waiting for the ML lock).
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import wave
from pathlib import Path

VERSION = "0.0-fake"


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def progress(p: float, message: str) -> None:
    emit({"event": "progress", "progress": p, "message": message})
    delay = float(os.environ.get("FAKE_DELAY", "0") or 0)
    if delay:
        time.sleep(delay)


def tool_info(tool: str, command: str) -> dict:
    return {"name": tool, "version": VERSION, "model": f"fake-{command}", "device": "cpu", "elapsed_s": 0.01}


def wav_duration(path: str) -> float:
    with wave.open(path, "rb") as w:
        return w.getnframes() / w.getframerate()


def mode_for(command: str) -> str:
    return os.environ.get(f"FAKE_MODE_{command.upper()}") or os.environ.get("FAKE_MODE") or "ok"


def write_json(out: Path, name: str, doc: dict, mode: str) -> Path:
    if mode == "wrongname":
        name = {"sections.json": "segments.json"}.get(name, "result-" + name)
    path = out / name
    text = json.dumps(doc)
    if mode == "nan":
        text = text.replace("0.5", "NaN", 1)
    path.write_text(text)
    return path


def build(tool: str, args: argparse.Namespace) -> list[tuple[str, dict]]:
    """(file name, document) pairs for one command."""
    info = tool_info(tool, args.command)
    cmd = args.command
    if cmd == "beats":
        dur = wav_duration(args.input)
        period = float(os.environ.get("FAKE_BEAT_S") or 0.5)
        beats = [round(i * period, 3) for i in range(int(dur / period) + 1) if i * period < dur]
        return [("beats.json", {"tool": info, "beats": beats, "downbeats": beats[::4]})]
    if cmd == "sections":
        assert Path(args.beats).is_file(), "--beats must point at beats.json"
        dur = wav_duration(args.input)
        return [("sections.json", {"tool": info, "sections": [
            {"start": 0.0, "end": round(dur / 2, 3), "label": "A"},
            {"start": round(dur / 2, 3), "end": round(dur, 3), "label": "B"}]})]
    if cmd == "chords":
        dur = wav_duration(args.input)
        labels = ["C:maj", "G:maj", "A:min", "F:maj"]
        chords, t, i = [], 0.0, 0
        while t < dur:
            end = min(dur, t + 2.0)
            chords.append({"start": round(t, 3), "end": round(end, 3), "label": labels[i % 4], "confidence": 0.9})
            t, i = end, i + 1
        return [("chords.json", {"tool": info, "chords": chords})]
    if cmd == "key":
        return [("key.json", {"tool": info, "tonic": "C", "mode": "major", "confidence": 0.8,
                              "alternatives": [{"tonic": "A", "mode": "minor", "score": 0.6}]})]
    if cmd == "melody":
        dur = wav_duration(args.input)
        hop = 0.01
        n = int(dur / hop)
        hz = [round(261.63 * 2 ** (((i // 50) % 8) / 12), 2) for i in range(n)]
        notes = [{"start": round(k * 0.5, 3), "end": round(k * 0.5 + 0.45, 3), "midi": 60 + k % 8,
                  "pitch": 60.0 + k % 8 + 0.1, "confidence": 0.9} for k in range(int(dur / 0.5))]
        return [("melody.json", {"tool": info, "f0": {"hop_s": hop, "t0_s": 0.0, "hz": hz, "confidence": [0.9] * n},
                                 "notes": notes})]
    if cmd == "lyrics":
        dur = wav_duration(args.input)
        words = [{"start": round(k * 0.5, 3), "end": round(k * 0.5 + 0.4, 3), "text": w, "confidence": 0.8}
                 for k, w in enumerate(["la", "la", "love", "you"]) if k * 0.5 < dur]
        return [("lyrics.json", {"tool": info, "language": args.language or "en", "segments": [
            {"start": 0.0, "end": round(min(dur, 2.0), 3), "text": " ".join(w["text"] for w in words), "words": words}]})]
    if cmd == "transcribe":
        notes = [{"start": 0.0, "end": 0.5, "midi": 48, "velocity": 90}, {"start": 0.5, "end": 1.0, "midi": 55, "velocity": 80}]
        return [(f"notes.{args.part}.json", {"tool": info, "part": args.part, "notes": notes, "pedal": []})]
    raise SystemExit(f"unknown command {cmd}")


def separate(tool: str, args: argparse.Namespace, out: Path, mode: str) -> list[str]:
    stems = ["vocals", "drums", "bass", "other"] if os.environ.get("FAKE_STEMS") == "4" else \
        ["vocals", "drums", "bass", "guitar", "piano", "other"]
    wrong = os.environ.get("FAKE_SEPARATE_FORMAT") == "wrong"
    with wave.open(args.input, "rb") as w:
        params = w.getparams()
        frames = w.readframes(params.nframes)
    files = {}
    for i, stem in enumerate(stems):
        progress((i + 1) / (len(stems) + 1), f"Separating {stem}")
        name = f"{stem}.wav"
        with wave.open(str(out / name), "wb") as o:
            if wrong:  # 48 kHz and 0.3 s short: the backend must conform it
                o.setnchannels(2)
                o.setsampwidth(2)
                o.setframerate(48000)
                n = max(1, int((params.nframes / params.framerate - 0.3) * 48000))
                o.writeframes(b"\x00\x01" * 2 * n)
            else:
                o.setparams(params)
                o.writeframes(frames if stem != "drums" else bytes(len(frames)))
        files[stem] = name
    info = tool_info(tool, "separate")
    info["model"] = os.environ.get("FAKE_SEPARATE_MODEL") or info["model"]
    doc = {"tool": info, "stems": files, "sample_rate": params.framerate, "num_samples": params.nframes}
    if mode == "invalid":
        doc["num_samples"] = "many"
    (out / "separation.json").write_text(json.dumps(doc))
    return [str(out / "separation.json")] + [str(out / f) for f in files.values()]


def setup(tool: str, args: argparse.Namespace) -> list[str]:
    models = Path(args.models_dir or os.environ.get("OVERTONE_MODELS_DIR", "models")) / tool
    models.mkdir(parents=True, exist_ok=True)
    target = models / f"fake-{args.quality or 'best'}.bin"
    for i in range(3):
        progress((i + 1) / 3, f"Downloading fake weights ({i + 1}/3)")
    if not target.exists():
        target.write_bytes(b"\x00" * 1024)
    return [str(target)]


def main(tool: str) -> None:
    parser = argparse.ArgumentParser(prog=f"overtone_{tool}")
    parser.add_argument("command")
    parser.add_argument("--out", required=True)
    for opt in ("--input", "--beats", "--stems-dir", "--chords", "--mix", "--language", "--part", "--quality",
                "--models-dir"):
        parser.add_argument(opt)
    parser.add_argument("--device", default="auto", choices=["auto", "mps", "cpu"])
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    mode = mode_for(args.command)
    if os.environ.get("FAKE_LOG"):
        with open(os.environ["FAKE_LOG"], "a") as fh:
            fh.write(" ".join([tool, *sys.argv[1:]]) + "\n")
    print(f"fake {tool} {args.command} starting (mode={mode})", file=sys.stderr, flush=True)
    start_delay = float(os.environ.get("FAKE_START_DELAY", "0") or 0)
    if start_delay:
        time.sleep(start_delay)

    if mode == "silent":
        time.sleep(600)
    if mode == "crash":
        raise RuntimeError(f"fake crash in {args.command}")
    progress(0.1, f"{args.command}: warming up")
    if mode == "hang":
        child = subprocess.Popen(["sleep", "600"])
        if os.environ.get("FAKE_PIDFILE"):
            Path(os.environ["FAKE_PIDFILE"]).write_text(f"{os.getpid()} {child.pid}")
        time.sleep(600)
    if mode == "fail":
        emit({"event": "error", "message": f"fake failure in {args.command}"})
        sys.exit(3)
    if mode == "garbage":
        print("this line is not JSON", flush=True)
        print("[1, 2, 3]", flush=True)
    emit({"event": "log", "level": "info", "message": f"{args.command} running on cpu"})

    if args.command == "setup":
        files = setup(tool, args)
    elif args.command == "separate":
        files = separate(tool, args, out, mode)
    else:
        files = []
        for name, doc in build(tool, args):
            if mode == "invalid":
                doc.pop("tool", None)
            files.append(str(write_json(out, name, doc, mode)))
    progress(1.0, "done")
    if mode == "noresult":
        return
    emit({"event": "result", "files": files})
    if mode == "linger":  # e.g. a thread pool that never shuts down at interpreter exit
        if os.environ.get("FAKE_PIDFILE"):
            Path(os.environ["FAKE_PIDFILE"]).write_text(f"{os.getpid()} 0")
        time.sleep(600)

