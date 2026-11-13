"""Health, system status and the Server-Sent Events stream."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse

from .. import __version__
from ..schema import SongEvent, SystemInfo
from .deps import services

router = APIRouter()


@router.get("/health")
def health() -> dict[str, object]:
    return {"ok": True, "version": __version__}


@router.get("/system", response_model=SystemInfo)
def system(request: Request) -> SystemInfo:
    """Disk space, tool availability (including ffmpeg) and model status."""
    return services(request).system.info()


@router.get("/events")
async def events(request: Request) -> StreamingResponse:
    """Server-Sent Events.  Each message is unnamed (``onmessage``) with JSON data:
    ``{type:"song", song}``, ``{type:"stage", song_id, stage, state}`` or ``{type:"deleted", song_id}``.

    On connect the stream first replays every song as a ``song`` event, so a reconnecting
    client is back in sync without polling.  A ``: ping`` comment keeps idle connections alive.
    """
    svc = services(request)
    ping_s = svc.settings.sse_ping_s

    async def stream():  # type: ignore[no-untyped-def]
        sub = svc.hub.subscribe()  # subscribe before the snapshot: nothing can fall in between
        try:
            yield "retry: 2000\n\n"
            for song in await run_in_threadpool(svc.library.list):
                yield f"data: {SongEvent(song=song).model_dump_json()}\n\n"
            while True:
                try:
                    data = await sub.get(timeout=ping_s)
                except EOFError:
                    break
                if data is None:
                    yield ": ping\n\n"
                else:
                    yield f"data: {data}\n\n"
        except asyncio.CancelledError:
            raise
        finally:
            sub.close()

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "Connection": "keep-alive"},
    )
