"""``python -m overtone [--host H] [--port P] [--reload] [--data-dir DIR]``: run the Overtone server."""

from __future__ import annotations

import argparse
import copy
import errno
import os
import socket
import sys
from pathlib import Path

import uvicorn
from uvicorn.config import LOGGING_CONFIG

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765


def _log_config(level: str) -> dict[str, object]:
    cfg = copy.deepcopy(LOGGING_CONFIG)
    cfg["loggers"]["overtone"] = {"handlers": ["default"], "level": level.upper(), "propagate": False}  # type: ignore[index]
    return cfg


def _port_problem(host: str, port: int) -> str | None:
    """A friendly message when the port cannot be bound (instead of uvicorn's traceback)."""
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)  # same as uvicorn: ignore TIME_WAIT
        try:
            sock.bind((host, port))
        except OSError as exc:
            if exc.errno == errno.EADDRINUSE:
                return f"Port {port} on {host} is already in use. Is Overtone already running? Try --port."
            return f"Cannot listen on {host}:{port}: {exc.strerror}"
    return None


def _data_dir_problem() -> str | None:
    """A friendly message when another server already uses the library (instead of a traceback)."""
    from .config import Settings
    from .services import DataDirInUse, DataDirLock

    lock = DataDirLock(Settings.from_env().data_dir)
    try:
        lock.acquire()
    except DataDirInUse as exc:
        return str(exc)
    except OSError:
        return None  # let the server report anything else
    lock.release()
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m overtone", description="Run the Overtone server.")
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"interface to listen on (default {DEFAULT_HOST})")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"port (default {DEFAULT_PORT})")
    parser.add_argument("--reload", action="store_true", help="restart when backend code changes (development)")
    parser.add_argument("--data-dir", type=Path, help="song library folder (default $OVERTONE_DATA_DIR or data/)")
    parser.add_argument("--log-level", default="info", choices=["critical", "error", "warning", "info", "debug"])
    parser.add_argument("--access-log", action="store_true", help="log every HTTP request")
    args = parser.parse_args(argv)

    if args.data_dir is not None:
        # via the environment so the --reload worker process sees it too
        os.environ["OVERTONE_DATA_DIR"] = str(args.data_dir.expanduser().resolve())
    problem = _data_dir_problem() or _port_problem(args.host, args.port)
    if problem:
        print(f"overtone: {problem}", file=sys.stderr)
        return 2

    package_dir = Path(__file__).resolve().parent
    uvicorn.run(
        "overtone.api:create_app",
        factory=True,
        host=args.host,
        port=args.port,
        reload=args.reload,
        reload_dirs=[str(package_dir)] if args.reload else None,
        reload_includes=["*.py"] if args.reload else None,
        reload_excludes=["._*", "*/._*", "__pycache__"] if args.reload else None,
        log_level=args.log_level,
        log_config=_log_config(args.log_level),
        access_log=args.access_log,
        # Open SSE streams never end on their own; don't let them hold up Ctrl-C.
        timeout_graceful_shutdown=3,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
