"""Per-song media and data routes: audio (HTTP Range), peaks, spectrogram, score, analysis, exports."""

from __future__ import annotations

import logging
import re
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse

from ..library import SongPaths
from ..media import MediaError
from ..schema import Score, Song, SpectrogramMeta
from ..score import to_chordpro, to_midi, to_musicxml
from ..util import safe_download_name
from .deps import check_media_name, file_response, get_song, json_file_response, services

log = logging.getLogger("overtone.api")
router = APIRouter()

ANALYSIS_NAME_RE = re.compile(r"^(beats|sections|chords|key|melody|lyrics|separation|notes\.[a-z]+)$")

EXPORTS = {
    "midi": ("audio/midi", ".mid", to_midi),
    "musicxml": ("application/vnd.recordare.musicxml+xml", ".musicxml", to_musicxml),
    "chordpro": ("text/plain; charset=utf-8", ".cho", to_chordpro),
}


# --------------------------------------------------------------------------- audio


@router.get("/songs/{song_id}/audio/mix")
@router.head("/songs/{song_id}/audio/mix", include_in_schema=False)
def audio_mix(request: Request, song_id: str) -> Response:
    """The canonical 44.1 kHz stereo PCM16 WAV (Range requests supported)."""
    song, paths = get_song(request, song_id)
    return file_response(request, check_media_name(song, paths, "mix"), "audio/wav")


@router.get("/songs/{song_id}/audio/stems/{stem}")
@router.head("/songs/{song_id}/audio/stems/{stem}", include_in_schema=False)
def audio_stem(request: Request, song_id: str, stem: str) -> Response:
    """One separated stem, sample-aligned with the mix (Range requests supported)."""
    song, paths = get_song(request, song_id)
    if stem == "mix":
        raise HTTPException(status_code=404, detail="Use /audio/mix for the mix")
    return file_response(request, check_media_name(song, paths, stem), "audio/wav")


# --------------------------------------------------------------------------- waveform + spectrogram


def _check_derived_ready(song: Song, name: str) -> None:
    """The mix's peaks and tiles are made by the ingest stage: don't race it with a second render."""
    if name == "mix" and song.stages["ingest"].status != "done":
        raise HTTPException(status_code=404, detail="The mix is still being prepared (ingest has not finished)")


@router.get("/songs/{song_id}/peaks/{name}")
def peaks(request: Request, song_id: str, name: str) -> Response:
    """``{sample_rate, samples_per_bin, channels, length, data}``; computed on first use for stems."""
    song, paths = get_song(request, song_id)
    check_media_name(song, paths, name)
    _check_derived_ready(song, name)
    try:
        path = services(request).derived.peaks_path(paths, name)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail=f"No audio for '{name}'") from None
    except (MediaError, RuntimeError) as exc:
        raise HTTPException(status_code=500, detail=f"Could not compute peaks for '{name}': {exc}") from None
    return json_file_response(request, path)


def _spectrogram(request: Request, song_id: str, name: str) -> tuple[SpectrogramMeta, SongPaths]:
    song, paths = get_song(request, song_id)
    check_media_name(song, paths, name)
    _check_derived_ready(song, name)
    try:
        meta = services(request).derived.spectrogram_meta(paths, name)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail=f"No audio for '{name}'") from None
    except (MediaError, RuntimeError, OSError) as exc:
        log.exception("Spectrogram failed for %s/%s", song_id, name)
        raise HTTPException(status_code=500, detail=f"Could not render the spectrogram for '{name}': {exc}") from None
    return meta, paths


@router.get("/songs/{song_id}/spectrogram/{name}", response_model=SpectrogramMeta)
def spectrogram_meta(request: Request, song_id: str, name: str) -> JSONResponse:
    """Tile layout of the magma log-frequency spectrogram; rendered on first use for stems.

    Rows run from ``f_max`` (top) to ``f_min`` (bottom) on a log scale: the frequency at
    fractional height ``y`` is ``f_max * (f_min / f_max) ** y``.  Tile ``i`` covers seconds
    ``[i, i + 1) * tile_width / px_per_second``; every tile is ``tile_width`` x ``height`` px.
    """
    meta, _ = _spectrogram(request, song_id, name)
    return JSONResponse(meta.model_dump(mode="json"), headers={"Cache-Control": "no-cache"})


@router.get("/songs/{song_id}/spectrogram/{name}/{index}.png")
@router.head("/songs/{song_id}/spectrogram/{name}/{index}.png", include_in_schema=False)
def spectrogram_tile(request: Request, song_id: str, name: str, index: str) -> Response:
    if not index.isdigit():
        raise HTTPException(status_code=404, detail="Tile index must be a non-negative integer")
    meta, paths = _spectrogram(request, song_id, name)
    i = int(index)
    if i >= meta.tiles:
        raise HTTPException(status_code=404, detail=f"Tile {i} does not exist ({meta.tiles} tiles)")
    return file_response(request, paths.spectrogram(name) / f"{i}.png", "image/png")


# --------------------------------------------------------------------------- score + analysis


@router.get("/songs/{song_id}/score", response_model=Score)
def score(request: Request, song_id: str) -> Response:
    _, paths = get_song(request, song_id)
    if not paths.score.is_file():
        raise HTTPException(status_code=404, detail="No score yet: it is built once the beat grid or another analysis is ready")
    return json_file_response(request, paths.score)


@router.get("/songs/{song_id}/analysis/{name}")
def analysis(request: Request, song_id: str, name: str) -> Response:
    """Raw tool output: beats, sections, chords, key, melody, lyrics, notes.<part>, separation."""
    _, paths = get_song(request, song_id)
    if not ANALYSIS_NAME_RE.match(name):
        raise HTTPException(status_code=404, detail=f"Unknown analysis '{name}'")
    path = paths.separation if name == "separation" else paths.analysis(name)
    if not path.is_file():
        raise HTTPException(status_code=404, detail=f"No '{name}' analysis for this song yet")
    return json_file_response(request, path)


@router.get("/songs/{song_id}/export/{fmt}")
def export(
    request: Request,
    song_id: str,
    fmt: str,
    transpose: int = Query(0, ge=-12, le=12, description="chordpro: semitones to transpose the key and chords"),
    capo: int = Query(0, ge=0, le=12, description="chordpro: capo fret; chords become the guitar shapes"),
    simple: bool = Query(False, description="chordpro: triads only"),
) -> Response:
    """Download the score as Standard MIDI, MusicXML or ChordPro.

    ChordPro takes the chart's "as shown" options (``transpose``, ``capo``, ``simple``); the other
    formats are always the song's own key.
    """
    song, paths = get_song(request, song_id)
    if fmt not in EXPORTS:
        raise HTTPException(status_code=404, detail=f"Unknown export format '{fmt}' (use midi, musicxml or chordpro)")
    if fmt != "chordpro" and (transpose or capo or simple):
        raise HTTPException(status_code=422, detail="transpose, capo and simple apply to the chordpro export only")
    if not paths.score.is_file():
        raise HTTPException(status_code=404, detail="No score to export yet")
    media_type, ext, exporter = EXPORTS[fmt]
    try:
        sc = Score.model_validate_json(paths.score.read_bytes())
        if fmt == "chordpro":
            content: str | bytes = to_chordpro(sc, transpose=transpose, capo=capo, simple=simple)
        else:
            content = exporter(sc)
    except NotImplementedError as exc:
        raise HTTPException(status_code=501, detail=f"{fmt} export is not available yet: {exc}") from None
    except Exception as exc:
        log.exception("Export %s failed for %s", fmt, song_id)
        raise HTTPException(status_code=500, detail=f"{fmt} export failed: {exc}") from None
    body = content.encode("utf-8") if isinstance(content, str) else bytes(content)
    filename = safe_download_name(song.title, ext)
    resp = Response(content=body, media_type=media_type, headers={"Cache-Control": "no-store"})
    ascii_name = filename.encode("ascii", "ignore").decode() or f"overtone{ext}"
    resp.headers["Content-Disposition"] = (
        f"attachment; filename=\"{ascii_name.replace(chr(34), '')}\"; filename*=UTF-8''{quote(filename)}"
    )
    return resp
