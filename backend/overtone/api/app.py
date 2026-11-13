"""FastAPI application factory (spec §5): ``/api`` routes plus the built frontend at ``/``."""

from __future__ import annotations

import asyncio
import logging
import signal
import threading
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from types import FrameType
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response

from .. import __version__
from ..config import Settings
from ..library import SongNotFound
from ..services import Services
from . import assets, info, songs

log = logging.getLogger("overtone.api")

FRONTEND_MISSING = """<!doctype html><html><head><meta charset="utf-8"><title>Overtone</title>
<style>body{background:#1d1d1f;color:#d6d6d6;font:14px -apple-system,system-ui,sans-serif;padding:48px}
code{background:#2b2b2e;padding:2px 6px;border-radius:2px}</style></head><body>
<h2>Overtone backend is running</h2>
<p>The web interface has not been built yet. Run <code>./run.sh</code> (it builds it), or
<code>cd frontend &amp;&amp; npm run build</code>, or use <code>scripts/dev.sh</code> for development.</p>
<p>API: <a style="color:#4ea1ff" href="/api/docs">/api/docs</a></p></body></html>"""


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    svc = Services.build(settings)

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        await run_in_threadpool(svc.start)
        _close_streams_on_exit_signal(svc)
        try:
            yield
        finally:
            svc.hub.close_all()
            await run_in_threadpool(svc.stop)

    app = FastAPI(
        title="Overtone",
        version=__version__,
        lifespan=lifespan,
        docs_url="/api/docs",
        redoc_url=None,
        openapi_url="/api/openapi.json",
    )
    app.state.services = svc

    @app.exception_handler(SongNotFound)
    async def song_not_found(_request: Request, exc: SongNotFound) -> JSONResponse:
        return JSONResponse(status_code=404, content={"detail": str(exc)})

    @app.exception_handler(Exception)
    async def unhandled(request: Request, exc: Exception) -> JSONResponse:
        log.exception("Unhandled error on %s %s", request.method, request.url.path)
        return JSONResponse(status_code=500, content={"detail": f"Internal error: {type(exc).__name__}: {exc}"})

    app.include_router(info.router, prefix="/api")
    app.include_router(songs.router, prefix="/api")
    app.include_router(assets.router, prefix="/api")
    _mount_frontend(app, settings.frontend_dist)
    return app


def _close_streams_on_exit_signal(svc: Services) -> None:
    """End open SSE streams as soon as Ctrl-C / SIGTERM arrives.

    The server waits for open responses before it shuts down, and an event stream never ends
    on its own, so without this every stop with a browser attached would stall for the
    graceful-shutdown timeout and log an error.  The handler is chained in front of the
    server's own (installed just before startup, restored by the server afterwards) and only
    schedules the close on the event loop, so nothing lock-related runs in signal context.
    """
    if threading.current_thread() is not threading.main_thread():
        return  # e.g. TestClient: signals belong to the main thread
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        previous = signal.getsignal(sig)
        if not callable(previous):
            continue

        def handler(signum: int, frame: FrameType | None, previous: Callable[..., Any] = previous) -> None:
            try:
                loop.call_soon_threadsafe(svc.hub.close_all)
            except RuntimeError:  # loop already closed
                pass
            previous(signum, frame)

        signal.signal(sig, handler)


def _mount_frontend(app: FastAPI, dist: Path) -> None:
    """Serve ``frontend/dist`` at ``/`` with SPA fallback; ``/api/*`` never falls through to it."""

    @app.api_route("/{full_path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    async def frontend(full_path: str, request: Request) -> Response:
        if full_path == "api" or full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail=f"No API route {request.url.path}")
        index = dist / "index.html"
        if not index.is_file():
            return HTMLResponse(FRONTEND_MISSING, status_code=503)
        parts = [p for p in full_path.split("/") if p]
        if any(p.startswith(".") for p in parts):  # dotfiles and macOS AppleDouble companions
            raise HTTPException(status_code=404, detail="Not found")
        root = dist.resolve()
        candidate = (root / Path(*parts)).resolve() if parts else root
        if parts and root in candidate.parents and candidate.is_file():
            immutable = parts[0] == "assets"  # Vite's hashed bundle names
            cache = "public, max-age=31536000, immutable" if immutable else "no-cache"
            return FileResponse(candidate, headers={"Cache-Control": cache})
        if parts and "." in parts[-1]:
            raise HTTPException(status_code=404, detail=f"{full_path} not found")  # a missing asset, not a route
        return FileResponse(index, media_type="text/html", headers={"Cache-Control": "no-cache"})
