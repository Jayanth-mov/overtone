"""Streaming ``multipart/form-data`` reader for song uploads.

Starlette's form parser spools large files to the system temp folder, which on this machine
is the nearly full internal disk.  This reader streams the ``file`` part straight into the
library's ``.incoming/`` folder on the SSD, enforces the size limit while bytes arrive, and
collects the small text fields (``quality``, ``language``).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path, PureWindowsPath
from typing import BinaryIO

from fastapi import HTTPException, Request
from starlette.requests import ClientDisconnect
from python_multipart.exceptions import FormParserError
from python_multipart.multipart import MultipartParser, parse_options_header

from ..library import Library
from ..util import unlink_quiet

AUDIO_EXTENSIONS = frozenset({
    ".mp3", ".wav", ".wave", ".flac", ".m4a", ".mp4", ".m4b", ".aac", ".aif", ".aiff", ".aifc",
    ".ogg", ".oga", ".opus", ".wma", ".webm", ".weba", ".mka", ".caf", ".alac", ".ac3", ".mp2",
})  # fmt: skip
MAX_FIELD_BYTES = 4096
LANGUAGE_RE = re.compile(r"^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})?$")


@dataclass
class ReceivedUpload:
    path: Path | None = None
    filename: str | None = None
    size: int = 0
    fields: dict[str, str] = field(default_factory=dict)

    def discard(self) -> None:
        if self.path is not None:
            unlink_quiet(self.path)


class _TooLarge(Exception):
    pass


def clean_filename(raw: str) -> str:
    """Basename only (browsers on Windows may send full paths), without control characters."""
    name = PureWindowsPath(raw).name if "\\" in raw else Path(raw).name
    name = re.sub(r"[\x00-\x1f\x7f]", "", name).strip()
    return name[:255]


async def receive_upload(request: Request, library: Library, max_bytes: int) -> ReceivedUpload:
    ctype = request.headers.get("content-type", "")
    mime, params = parse_options_header(ctype)
    if mime != b"multipart/form-data":
        raise HTTPException(status_code=415, detail="Expected a multipart/form-data upload with a 'file' field")
    boundary = params.get(b"boundary")
    if not boundary:
        raise HTTPException(status_code=400, detail="Malformed upload: missing multipart boundary")
    limit_mb = max_bytes / (1024 * 1024)
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > max_bytes + 1024 * 1024:
        raise HTTPException(status_code=413, detail=f"File too large (the limit is {limit_mb:.0f} MB)")

    result = ReceivedUpload()
    part: dict[str, object] = {}
    header_name = bytearray()
    header_value = bytearray()
    headers: dict[str, bytes] = {}
    sink: BinaryIO | None = None

    def on_part_begin() -> None:
        headers.clear()
        part.clear()

    def on_header_field(data: bytes, start: int, end: int) -> None:
        header_name.extend(data[start:end])

    def on_header_value(data: bytes, start: int, end: int) -> None:
        header_value.extend(data[start:end])

    def on_header_end() -> None:
        headers[header_name.decode("latin-1").strip().lower()] = bytes(header_value)
        header_name.clear()
        header_value.clear()

    def on_headers_finished() -> None:
        nonlocal sink
        # Browsers send the file name as raw UTF-8.  parse_options_header round-trips values
        # through latin-1, so feed it latin-1 text and decode the returned bytes as UTF-8.
        raw = headers.get("content-disposition", b"")
        _, opts = parse_options_header(raw.decode("latin-1"))
        name = opts.get(b"name", b"").decode("utf-8", "replace")
        filename = opts.get(b"filename")
        part["name"] = name
        if filename is not None:
            fname = clean_filename(filename.decode("utf-8", "replace"))
            if name == "file" and result.path is None:
                suffix = Path(fname).suffix.lower()[:12]
                result.path = library.new_incoming_path(suffix if re.fullmatch(r"\.[a-z0-9]+", suffix) else "")
                result.filename = fname
                sink = open(result.path, "wb")  # noqa: SIM115 - closed in on_part_end / finally
                part["kind"] = "file"
            else:
                part["kind"] = "ignore"  # extra files are drained and dropped
        else:
            part["kind"] = "field"
            part["value"] = bytearray()

    def on_part_data(data: bytes, start: int, end: int) -> None:
        kind = part.get("kind")
        if kind == "file" and sink is not None:
            result.size += end - start
            if result.size > max_bytes:
                raise _TooLarge
            sink.write(data[start:end])
        elif kind == "field":
            buf = part["value"]
            assert isinstance(buf, bytearray)
            if len(buf) + (end - start) > MAX_FIELD_BYTES:
                raise HTTPException(status_code=400, detail=f"Form field '{part.get('name')}' is too long")
            buf.extend(data[start:end])

    def on_part_end() -> None:
        nonlocal sink
        if part.get("kind") == "file" and sink is not None:
            sink.close()
            sink = None
        elif part.get("kind") == "field":
            value = part.get("value")
            assert isinstance(value, bytearray)
            result.fields[str(part.get("name"))] = value.decode("utf-8", "replace").strip()

    parser = MultipartParser(
        boundary,
        {
            "on_part_begin": on_part_begin,
            "on_header_field": on_header_field,
            "on_header_value": on_header_value,
            "on_header_end": on_header_end,
            "on_headers_finished": on_headers_finished,
            "on_part_data": on_part_data,
            "on_part_end": on_part_end,
        },
    )
    try:
        async for chunk in request.stream():
            if chunk:
                parser.write(chunk)
        parser.finalize()
    except _TooLarge:
        result.discard()
        raise HTTPException(status_code=413, detail=f"File too large (the limit is {limit_mb:.0f} MB)") from None
    except FormParserError as exc:
        result.discard()
        raise HTTPException(status_code=400, detail=f"Malformed upload: {exc}") from None
    except ClientDisconnect:
        # The browser aborted the upload: nobody is listening for a response, just clean up.
        result.discard()
        raise HTTPException(status_code=400, detail="Upload cancelled by the client") from None
    except BaseException:
        result.discard()
        raise
    finally:
        if sink is not None:
            sink.close()
    return result
