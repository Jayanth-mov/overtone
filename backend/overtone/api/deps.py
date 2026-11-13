"""Request helpers shared by the route modules."""

from __future__ import annotations

import os
import re
from email.utils import formatdate
from pathlib import Path

from fastapi import HTTPException, Request
from fastapi.responses import FileResponse, Response
from starlette.types import Receive, Scope, Send

from ..library import SongNotFound, SongPaths
from ..schema import CANONICAL_STEMS, Song
from ..services import Services

NO_CACHE = "no-cache"  # always revalidate (cheap 304s), because re-processing rewrites files in place

_BYTE_RANGE = re.compile(r"^\s*(\d*)\s*-\s*(\d*)\s*$")


def usable_range(value: str) -> bool:
    """True for a well-formed ``bytes=`` range set (satisfiable or not; that is checked later)."""
    unit, sep, spec = value.partition("=")
    if not sep or unit.strip().lower() != "bytes":
        return False
    for part in spec.split(","):
        m = _BYTE_RANGE.match(part)
        if m is None:
            return False
        first, last = m.groups()
        if not first and not last:
            return False
        if first and last and int(first) > int(last):
            return False
    return True


class RangeFileResponse(FileResponse):
    """A FileResponse that ignores a Range header it cannot use and sends the whole file.

    RFC 9110 §14.2: a server MUST ignore a Range header with a range unit it does not
    understand and MAY ignore an invalid one; Starlette answers both with a plain-text 400,
    which a media element treats as a failed load.  Unsatisfiable ranges still get 416.
    """

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        headers = scope.get("headers") or []
        value = next((v for k, v in headers if k == b"range"), None)
        if value is not None and not usable_range(value.decode("latin-1")):
            scope = {**scope, "headers": [(k, v) for k, v in headers if k != b"range"]}
        await super().__call__(scope, receive, send)


def services(request: Request) -> Services:
    return request.app.state.services  # type: ignore[no-any-return]


def get_song(request: Request, song_id: str) -> tuple[Song, SongPaths]:
    svc = services(request)
    try:
        return svc.library.get(song_id), svc.library.paths(song_id)
    except SongNotFound:
        raise HTTPException(status_code=404, detail=f"Song '{song_id}' not found") from None


def check_media_name(song: Song, paths: SongPaths, name: str) -> Path:
    """Source WAV for ``name`` ("mix" or a stem), or a 404 that says what is missing."""
    if name == "mix":
        if not paths.audio.is_file():
            raise HTTPException(status_code=404, detail="No audio yet: the ingest stage has not finished")
        return paths.audio
    if name not in CANONICAL_STEMS:
        raise HTTPException(status_code=404, detail=f"Unknown source '{name}' (use 'mix' or a stem name)")
    stem = paths.stem(name)
    if not stem.is_file():
        raise HTTPException(status_code=404, detail=f"Stem '{name}' is not available for this song")
    return stem


def file_response(
    request: Request,
    path: Path,
    media_type: str,
    *,
    cache_control: str = NO_CACHE,
    download_name: str | None = None,
) -> Response:
    """A FileResponse with ETag/Last-Modified, ``304 Not Modified`` and HTTP Range support."""
    try:
        st = os.stat(path)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail=f"{path.name} not found") from None
    resp = RangeFileResponse(path, media_type=media_type, stat_result=st, filename=download_name,
                             headers={"Cache-Control": cache_control})
    etag = resp.headers.get("etag")
    inm = request.headers.get("if-none-match")
    if etag and inm and etag in [t.strip() for t in inm.split(",")]:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": cache_control,
                                                  "Last-Modified": formatdate(st.st_mtime, usegmt=True)})
    return resp


def json_file_response(request: Request, path: Path) -> Response:
    return file_response(request, path, "application/json")
