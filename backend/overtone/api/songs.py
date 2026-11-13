"""Song library routes: list, upload, read, rename/options/overrides, delete, process, cancel."""

from __future__ import annotations

import logging
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from ..library import SongNotFound
from ..media import MediaError, probe
from ..schema import ProcessRequest, Song, SongDeletedEvent, SongEvent, SongOptions, SongPatch
from ..score.remap import grid_changed
from ..util import title_from_filename
from .deps import get_song, services
from .upload import AUDIO_EXTENSIONS, LANGUAGE_RE, receive_upload

log = logging.getLogger("overtone.api")
router = APIRouter()


class _OverridesChanged(Exception):
    pass


def _fmt_minutes(seconds: float) -> str:
    m, s = divmod(int(round(seconds)), 60)
    return f"{m}:{s:02d}"


@router.get("/songs", response_model=list[Song])
def list_songs(request: Request) -> list[Song]:
    return services(request).library.list()


@router.post(
    "/songs",
    status_code=201,
    response_model=Song,
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "multipart/form-data": {
                    "schema": {
                        "type": "object",
                        "required": ["file"],
                        "properties": {
                            "file": {"type": "string", "format": "binary"},
                            "quality": {"type": "string", "enum": ["fast", "best"]},
                            "language": {"type": "string", "description": "lyrics language, e.g. 'en'; empty = auto"},
                        },
                    }
                }
            },
        }
    },
)
async def upload_song(request: Request) -> JSONResponse:
    """Upload a song (multipart ``file``, optional ``quality`` and ``language``) and queue the pipeline."""
    svc = services(request)
    upload = await receive_upload(request, svc.library, svc.settings.max_upload_bytes)
    try:
        if upload.path is None or not upload.filename:
            raise HTTPException(status_code=400, detail="No file in the upload (expected a 'file' field)")
        if upload.size == 0:
            raise HTTPException(status_code=400, detail="The uploaded file is empty")
        ext = Path(upload.filename).suffix.lower()
        if ext not in AUDIO_EXTENSIONS:
            supported = ", ".join(sorted(e.lstrip(".") for e in AUDIO_EXTENSIONS))
            raise HTTPException(status_code=415,
                                detail=f"Unsupported file type '{ext or upload.filename}'. Supported: {supported}")
        quality = upload.fields.get("quality") or "best"
        if quality not in ("fast", "best"):
            raise HTTPException(status_code=422, detail="quality must be 'fast' or 'best'")
        language = (upload.fields.get("language") or "").strip() or None
        if language is not None and language.lower() in ("auto", "none"):
            language = None
        if language is not None and not LANGUAGE_RE.match(language):
            raise HTTPException(status_code=422, detail=f"language must be a language code such as 'en', not {language!r}")

        try:
            info = await run_in_threadpool(probe, upload.path, svc.settings.ffprobe)
        except MediaError as exc:
            raise HTTPException(status_code=415, detail=f"Could not read audio from '{upload.filename}': {exc}") from None
        if info.duration_s and info.duration_s > svc.settings.max_duration_s:
            raise HTTPException(
                status_code=422,
                detail=f"The song is too long ({_fmt_minutes(info.duration_s)}; the limit is "
                f"{_fmt_minutes(svc.settings.max_duration_s)})",
            )
        if info.duration_s and info.duration_s < svc.settings.min_duration_s:
            raise HTTPException(status_code=422, detail="The audio is too short to analyse (under a second)")

        song = await run_in_threadpool(
            lambda: svc.library.create(
                upload=upload.path,  # type: ignore[arg-type]
                filename=upload.filename,  # type: ignore[arg-type]
                title=info.title or title_from_filename(upload.filename or "Untitled"),
                artist=info.artist,
                duration_s=info.duration_s,
                channels=info.channels,
                size_bytes=upload.size,
                options=SongOptions(quality=quality, language=language),  # type: ignore[arg-type]
            )
        )
        upload.path = None  # moved into the song folder
    finally:
        upload.discard()
    log.info("Imported %s as %s (%.1f s, %s)", song.filename, song.id, song.duration_s, info.codec)
    song = await run_in_threadpool(svc.jobs.submit, song.id)
    return JSONResponse(status_code=201, content=song.model_dump(mode="json"))


@router.get("/songs/{song_id}", response_model=Song)
def read_song(request: Request, song_id: str) -> Song:
    song, _ = get_song(request, song_id)
    return song


@router.patch("/songs/{song_id}", response_model=Song)
def patch_song(request: Request, song_id: str, patch: SongPatch) -> Song:
    """Rename, change processing options, or apply score quick-fixes (rebuilds the score)."""
    svc = services(request)
    current, _ = get_song(request, song_id)
    changes = patch.model_dump(exclude_unset=True)
    if "title" in changes and (patch.title is None or not patch.title.strip()):
        raise HTTPException(status_code=422, detail="title cannot be empty")
    if patch.options is not None and patch.options.language is not None and not LANGUAGE_RE.match(patch.options.language):
        raise HTTPException(status_code=422, detail="options.language must be a language code such as 'en'")

    # A new beat grid (tempo_multiplier, downbeat_shift, beats_per_bar) renumbers every tick: carry the
    # chord and lyric edits, which are keyed by ticks of the current score, over to it before saving.
    # Edits sent in the same PATCH are taken to be in the current score's ticks too.
    remapped = None
    if patch.overrides is not None:
        merged = patch.overrides.apply_to(current.overrides)
        if grid_changed(current.overrides, merged) and (merged.chord_edits or merged.lyric_edits):
            try:
                remapped = svc.jobs.remap_edits(song_id, current, merged)
            except SongNotFound:
                raise HTTPException(status_code=404, detail=f"Song '{song_id}' not found") from None

    def apply(s: Song) -> None:
        if "title" in changes and patch.title is not None:
            s.title = patch.title.strip()[:300]
        if "artist" in changes:
            s.artist = (patch.artist or "").strip()[:300] or None
        # Merge only the fields the client sent: {"overrides": {"tempo_multiplier": 2}} must not
        # wipe the chord edits (pydantic would fill every omitted field with its default).
        if patch.options is not None:
            s.options = s.options.model_copy(update=patch.options.model_dump(exclude_unset=True))
        if remapped is not None:
            if s.overrides != current.overrides:  # another edit landed while the edits were being remapped
                raise _OverridesChanged
            s.overrides = remapped
        elif patch.overrides is not None:
            s.overrides = patch.overrides.apply_to(s.overrides)

    try:
        song = svc.library.update(song_id, apply, notify=lambda s: svc.hub.publish(SongEvent(song=s)))
    except SongNotFound:
        raise HTTPException(status_code=404, detail=f"Song '{song_id}' not found") from None
    except _OverridesChanged:
        raise HTTPException(status_code=409, detail="The score overrides changed meanwhile; try again") from None
    # The title and the overrides both feed score.json: rebuild it now (fast, no ML involved).
    affects_score = "title" in changes or patch.overrides is not None
    if affects_score and song.stages["ingest"].status == "done":
        try:
            song = svc.jobs.rebuild_score(song_id, reason="your edits")
        except SongNotFound:
            raise HTTPException(status_code=404, detail=f"Song '{song_id}' not found") from None
    return song


@router.delete("/songs/{song_id}", status_code=204)
def delete_song(request: Request, song_id: str) -> Response:
    svc = services(request)
    get_song(request, song_id)
    try:
        svc.jobs.cancel(song_id, wait_s=30.0)
        svc.library.delete(song_id)
    except SongNotFound:
        raise HTTPException(status_code=404, detail=f"Song '{song_id}' not found") from None
    svc.hub.publish(SongDeletedEvent(song_id=song_id))
    return Response(status_code=204)


@router.post("/songs/{song_id}/process", response_model=Song)
def process_song(request: Request, song_id: str, body: ProcessRequest | None = None) -> Song:
    """Queue stages again (default: the whole pipeline).  Done stages are skipped unless ``force``."""
    svc = services(request)
    get_song(request, song_id)
    req = body or ProcessRequest()
    try:
        return svc.jobs.submit(song_id, req.stages, force=req.force)
    except SongNotFound:
        raise HTTPException(status_code=404, detail=f"Song '{song_id}' not found") from None
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from None


@router.post("/songs/{song_id}/cancel", response_model=Song)
def cancel_song(request: Request, song_id: str) -> Song:
    """Stop the song's running stage and drop its queued work."""
    svc = services(request)
    get_song(request, song_id)
    try:
        return svc.jobs.cancel(song_id, wait_s=10.0)
    except SongNotFound:
        raise HTTPException(status_code=404, detail=f"Song '{song_id}' not found") from None
