"""Set up the ML tools (used by ``scripts/setup.sh``).

For every tool project under ``backend/tools/`` (the five pipeline tools plus any extra
ones): sync its uv environment, then run ``<tool> setup --quality <q>`` through
``scripts/mlrun`` so it downloads and verifies its model weights into ``models/``.  The
outcome (and the model files each tool reported) is recorded in
``models/.overtone-setup.json``, which ``GET /api/system`` reads for model status.

    python -m overtone.toolsetup [--tools rhythm,vocals] [--quality best|fast|all] [--check] [--no-sync]

Exit code 0 when every tool that exists was set up (missing tools are reported, not errors).
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

from .config import Settings
from .media import ffmpeg_version
from .procs import kill_process_group
from .system import SystemReporter, read_setup_record
from .tools import TOOL_NAMES, ToolRegistry
from .util import atomic_write_json, remove_appledouble, rmtree, utcnow_iso, visible_entries

CHROME = Path("/Applications/Google Chrome.app")


@dataclass
class Outcome:
    tool: str
    present: bool
    synced: bool | None = None
    setup_ok: bool | None = None
    files: list[str] = field(default_factory=list)
    message: str = ""


def human_size(n: float) -> str:
    """``1234567`` -> ``"1.2 MB"`` (decimal units, as Finder shows them)."""
    if n < 1000:
        return f"{n:.0f} B"
    unit = "KB"
    for unit in ("KB", "MB", "GB"):
        n /= 1000
        if n < 1000:
            break
    return f"{n:.1f} {unit}"


def discover(settings: Settings) -> list[str]:
    """The pipeline tools first (in pipeline order), then any other tool projects found."""
    extra = sorted(
        e.name for e in visible_entries(settings.tools_dir)
        if e.is_dir() and (Path(e.path) / "pyproject.toml").is_file() and e.name not in TOOL_NAMES
    )
    return [*TOOL_NAMES, *extra]


class Console:
    def __init__(self) -> None:
        self.tty = sys.stdout.isatty()
        self._live = False

    def line(self, text: str = "") -> None:
        if self._live:
            sys.stdout.write("\r\x1b[2K" if self.tty else "\n")
            self._live = False
        print(text, flush=True)

    def live(self, text: str) -> None:
        if self.tty:
            sys.stdout.write("\r\x1b[2K" + text[: shutil.get_terminal_size((100, 20)).columns - 1])
            sys.stdout.flush()
            self._live = True


# uv failures caused by this exFAT volume, worth one more try after removing AppleDouble files:
# macOS writes "._*" companions while uv is still installing a wheel (its .data/scripts), so uv's
# RECORD check fails; and leftover companions make uninstalls fail with "Directory not empty".
UV_RETRY_MARKERS = ("RECORD file doesn't match wheel contents", "Directory not empty")


def _uv_sync_once(settings: Settings, project: Path, log: Path) -> tuple[int, bool]:
    """One ``uv sync``, its output streamed into ``log``; returns (exit code, worth a retry)."""
    removed = remove_appledouble(project / ".venv")
    retry = False
    with open(log, "ab") as fh:
        fh.write(f"\n==== {utcnow_iso()} uv sync --project {project} ====\n".encode())
        if removed:
            fh.write(f"[overtone] removed {removed} AppleDouble (._*) files from {project / '.venv'}\n".encode())
        fh.flush()
        proc = subprocess.Popen([settings.uv, "sync", "--project", str(project)], stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, env=settings.tool_env(),
                                cwd=project)
        assert proc.stdout is not None
        try:
            for raw in proc.stdout:
                fh.write(raw)
                if not retry:
                    text = raw.decode("utf-8", "replace")
                    retry = any(marker in text for marker in UV_RETRY_MARKERS)
            rc = proc.wait()
        except BaseException:  # Ctrl-C: uv shares our terminal and gets it too; do not leave it behind
            proc.kill()
            proc.wait()
            raise
        finally:
            proc.stdout.close()
    return rc, retry


def sync_env(settings: Settings, project: Path, console: Console, log: Path) -> tuple[bool, str]:
    """``uv sync`` a tool environment, with the workarounds this exFAT volume needs.

    AppleDouble files inside ``.venv`` are deleted first, and a sync that failed on one of
    :data:`UV_RETRY_MARKERS` is retried once (after another clean-up).
    """
    console.live(f"  syncing environment ({project.name})…")
    rc, retry = _uv_sync_once(settings, project, log)
    if rc != 0 and retry:
        console.live(f"  syncing environment ({project.name}), second attempt…")
        rc, _ = _uv_sync_once(settings, project, log)
        if rc == 0:
            return True, "environment synced (second attempt, after a macOS AppleDouble race)"
    if rc != 0:
        return False, f"uv sync failed (exit {rc}); see {log}"
    return True, "environment synced"


def run_setup(settings: Settings, registry: ToolRegistry, tool: str, quality: str, console: Console,
              log: Path) -> tuple[bool, list[str], str]:
    """Run one ``setup`` command; returns (ok, model files reported, message)."""
    out_dir = settings.cache_dir / "setup" / tool
    out_dir.mkdir(parents=True, exist_ok=True)
    cmd = registry.command(tool, "setup", out_dir, ["--quality", quality])
    files: list[str] = []
    error: str | None = None
    got_result = False
    started = time.monotonic()
    with open(log, "ab") as fh:
        fh.write(f"\n==== {utcnow_iso()} {' '.join(cmd)} ====\n".encode())
        fh.flush()
        try:
            proc = subprocess.Popen(cmd, cwd=registry.cwd(tool), env=settings.tool_env(), stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=fh, start_new_session=True)
        except OSError as exc:
            return False, [], f"could not start: {exc}"
        assert proc.stdout is not None
        try:
            for raw in proc.stdout:
                line = raw.decode("utf-8", "replace").strip()
                try:
                    event = json.loads(line)
                except ValueError:
                    fh.write(f"[stdout] {line}\n".encode())
                    continue
                if not isinstance(event, dict):
                    continue
                kind = event.get("event")
                if kind == "progress":
                    try:
                        pct = float(event.get("progress") or 0.0) * 100
                    except (TypeError, ValueError):
                        pct = 0.0
                    console.live(f"  {quality}: {pct:5.1f}%  {event.get('message') or ''}")
                elif kind == "log":
                    fh.write(f"[{event.get('level', 'info')}] {event.get('message', '')}\n".encode())
                elif kind == "result":
                    got_result = True
                    files = [str(f) for f in event.get("files") or []]
                elif kind == "error":
                    error = str(event.get("message") or "setup reported an error")
            rc = proc.wait()
        except KeyboardInterrupt:
            # The tool runs in its own session (mlrun -> lockf -> uv -> python), so Ctrl-C never
            # reached it: stop the whole group, or the download would go on holding the ML lock.
            kill_process_group(proc, settings.kill_grace_s)
            raise
        finally:
            proc.stdout.close()
    rmtree(out_dir)
    elapsed = time.monotonic() - started
    if rc != 0:
        return False, files, f"{error or 'setup failed'} (exit {rc}); see {log}"
    if error:
        return False, files, error
    if not got_result:
        return False, files, f"setup finished without reporting a result; see {log}"
    return True, files, f"{quality} ready in {elapsed:.0f} s"


def write_record(settings: Settings, outcomes: list[Outcome], qualities: list[str]) -> None:
    record = read_setup_record(settings.setup_record)
    for o in outcomes:
        if o.setup_ok is None:
            continue
        record[o.tool] = {"ok": bool(o.setup_ok), "qualities": qualities, "finished_at": utcnow_iso(),
                          "files": o.files, "message": o.message}
    settings.models_dir.mkdir(parents=True, exist_ok=True)
    atomic_write_json(settings.setup_record, {"version": 1, "tools": record})


def prerequisites(settings: Settings) -> list[str]:
    """Problems with the machine itself (empty list when all is well)."""
    missing = []
    for name, binary in (("ffmpeg", settings.ffmpeg), ("ffprobe", settings.ffprobe)):
        if ffmpeg_version(binary) is None:
            missing.append(f"{name} not found: brew install ffmpeg")
    if not Path(settings.uv).exists() and shutil.which(settings.uv) is None:
        missing.append("uv not found in .tools/bin (see docs/spec.md §2.2)")
    for exe in ("node", "npm"):
        if shutil.which(exe) is None:
            missing.append(f"{exe} not found: install Node 22")
    if not (settings.root / "frontend" / "node_modules").is_dir():
        missing.append("frontend dependencies not installed (cd frontend && npm ci)")
    if not CHROME.exists():
        missing.append("Google Chrome not found (needed for Web MIDI)")
    return missing


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m overtone.toolsetup", description=__doc__.split("\n\n")[0])
    parser.add_argument("--tools", help="comma-separated tool names (default: all found)")
    parser.add_argument("--quality", choices=["best", "fast", "all"], default="all",
                        help="which model set to download (default: all)")
    parser.add_argument("--check", action="store_true", help="only report what is installed; change nothing")
    parser.add_argument("--no-sync", action="store_true", help="skip 'uv sync' of the tool environments")
    args = parser.parse_args(argv)

    settings = Settings.from_env()
    registry = ToolRegistry(settings)
    console = Console()
    qualities = ["best", "fast"] if args.quality == "all" else [args.quality]
    names = discover(settings)
    if args.tools:
        wanted = [t.strip() for t in args.tools.split(",") if t.strip()]
        unknown = [t for t in wanted if t not in names and not (settings.tools_dir / t).is_dir()]
        if unknown:
            console.line(f"Unknown tool(s): {', '.join(unknown)}")
        names = [t for t in wanted if t not in unknown]
    log_dir = settings.cache_dir / "setup"
    log_dir.mkdir(parents=True, exist_ok=True)
    record = read_setup_record(settings.setup_record)
    # The same answer GET /api/system gives: the setup record, else the tool's own model folder.
    model_status = SystemReporter(settings, registry).model_status() if args.check else {}

    outcomes: list[Outcome] = []
    console.line(f"Overtone tool setup ({'check only' if args.check else 'qualities: ' + ', '.join(qualities)})")
    for tool in names:
        project = registry.project_dir(tool)
        present = (project / "pyproject.toml").is_file()
        outcome = Outcome(tool=tool, present=present)
        outcomes.append(outcome)
        if not present:
            outcome.message = f"not installed ({project} is missing)"
            console.line(f"- {tool:<9} MISSING   {outcome.message}")
            continue
        if args.check:
            st = registry.status(tool)
            rec = record.get(tool) or {}
            ms = model_status.get(tool)
            if rec.get("ok"):
                models_ok, models = True, "models set up"
            elif ms is not None and ms.present:
                size = f", {human_size(ms.size_bytes)}" if ms.size_bytes else ""
                models_ok, models = True, f"models present in {ms.path}{size} (not verified by setup)"
            else:
                models_ok, models = False, "models not set up"
            outcome.message = f"{st.detail}; {models}"
            console.line(f"- {tool:<9} {'OK' if st.available and models_ok else 'TODO':<9} {outcome.message}")
            continue
        console.line(f"- {tool}")
        log = log_dir / f"{tool}.log"
        if not args.no_sync and settings.tool_launcher == "uv":
            outcome.synced, msg = sync_env(settings, project, console, log)
            console.line(f"  {msg}")
            if not outcome.synced:
                outcome.setup_ok = False
                outcome.message = msg
                continue
        if registry.package_dir(tool) is None:
            outcome.setup_ok = False
            outcome.message = f"overtone_{tool}/__main__.py is missing"
            console.line(f"  {outcome.message}")
            continue
        ok_all = True
        messages = []
        for quality in qualities:
            ok, files, msg = run_setup(settings, registry, tool, quality, console, log)
            console.line(f"  {'ok  ' if ok else 'FAIL'} {msg}")
            ok_all &= ok
            outcome.files.extend(f for f in files if f not in outcome.files)
            messages.append(msg)
        outcome.setup_ok = ok_all
        outcome.message = "; ".join(messages)

    if not args.check:
        write_record(settings, outcomes, qualities)

    console.line()
    console.line("Summary")
    for o in outcomes:
        state = "missing" if not o.present else ("ready" if o.setup_ok else "FAILED" if o.setup_ok is False else "-")
        console.line(f"  {o.tool:<9} {state:<8} {o.message}")
    problems = prerequisites(settings)
    for p in problems:
        console.line(f"  ! {p}")
    missing = [o.tool for o in outcomes if not o.present]
    if missing:
        console.line(f"  Not installed yet: {', '.join(missing)} (their pipeline stages will be skipped)")
    failed = [o.tool for o in outcomes if o.setup_ok is False]
    if failed:
        console.line(f"  Setup failed for: {', '.join(failed)} (logs in {log_dir})")
    return 1 if failed or (problems and not args.check and any("ffmpeg" in p or "uv" in p for p in problems)) else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\ninterrupted", file=sys.stderr)
        sys.exit(130)
