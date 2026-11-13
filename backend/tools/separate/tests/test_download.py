"""Model download: verification, mirrors, resume and the verified-files manifest.

urllib is replaced by an in-process fake server, so no sockets are opened.
"""

from __future__ import annotations

import hashlib
import io
import urllib.error

import pytest

from overtone_separate import download
from overtone_separate.download import DownloadError, Manifest, ensure_file, ensure_model
from overtone_separate.registry import ModelFile, ModelSpec

PAYLOAD = bytes(range(256)) * 4000  # 1 MB
SHA = hashlib.sha256(PAYLOAD).hexdigest()


class FakeResponse(io.BytesIO):
    def __init__(self, data: bytes, status: int) -> None:
        super().__init__(data)
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


class FakeServer:
    """url -> bytes (or an exception to raise); honours `Range: bytes=N-` when ranges=True."""

    def __init__(self, files: dict, ranges: bool = True, cut_after: int | None = None) -> None:
        self.files = files
        self.ranges = ranges
        self.cut_after = cut_after  # simulate a dropped connection after N bytes (first request)
        self.requests: list[tuple[str, str | None]] = []

    def urlopen(self, req, timeout=None, context=None):
        url = req.full_url
        rng = req.get_header("Range")
        self.requests.append((url, rng))
        body = self.files.get(url)
        if isinstance(body, Exception):
            raise body
        if body is None:
            raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
        status = 200
        if rng and self.ranges:
            start = int(rng.split("=")[1].rstrip("-"))
            body = body[start:]
            status = 206
        if self.cut_after is not None:
            body = body[: self.cut_after]
            self.cut_after = None
        return FakeResponse(body, status)


@pytest.fixture
def server(monkeypatch):
    def install(files: dict, **kw) -> FakeServer:
        fake = FakeServer(files, **kw)
        monkeypatch.setattr(download.urllib.request, "urlopen", fake.urlopen)
        monkeypatch.setattr(download.time, "sleep", lambda s: None)
        return fake

    return install


def _mf(*urls: str) -> ModelFile:
    return ModelFile(name="weights.bin", size=len(PAYLOAD), sha256=SHA, urls=tuple(urls))


def _ensure(root, mf, force=False, logs=None):
    manifest = Manifest(root)
    return ensure_file(root, root / "m", mf, manifest, force_verify=force, progress=lambda f, m: None,
                       log=lambda m, lvl="info": (logs.append((lvl, m)) if logs is not None else None))


def test_download_verify_and_manifest(work_dir, server) -> None:
    fake = server({"https://a/weights": PAYLOAD})
    path = _ensure(work_dir, _mf("https://a/weights"))
    assert path.read_bytes() == PAYLOAD
    assert not (work_dir / "m" / "weights.bin.partial").exists()
    assert Manifest(work_dir).is_verified(work_dir, path, SHA)
    # Second call: trusted from the manifest, no request, no re-hash.
    _ensure(work_dir, _mf("https://a/weights"))
    assert len(fake.requests) == 1


def test_bad_mirror_falls_back_to_the_next(work_dir, server) -> None:
    logs: list = []
    fake = server({"https://bad/w": b"x" * len(PAYLOAD), "https://good/w": PAYLOAD})
    path = _ensure(work_dir, _mf("https://missing/w", "https://bad/w", "https://good/w"), logs=logs)
    assert path.read_bytes() == PAYLOAD
    assert [u for u, _ in fake.requests] == ["https://missing/w", "https://bad/w", "https://good/w"]
    assert any("SHA-256" in m for _, m in logs)


def test_interrupted_download_is_resumed_with_range(work_dir, server) -> None:
    fake = server({"https://a/w": PAYLOAD}, cut_after=300_000)
    path = _ensure(work_dir, _mf("https://a/w"))
    assert path.read_bytes() == PAYLOAD
    assert fake.requests[0][1] is None and fake.requests[1][1] == "bytes=300000-"


def test_server_without_range_support_restarts_cleanly(work_dir, server) -> None:
    fake = server({"https://a/w": PAYLOAD}, ranges=False, cut_after=123_456)
    path = _ensure(work_dir, _mf("https://a/w"))
    assert path.read_bytes() == PAYLOAD and len(fake.requests) == 2


def test_corrupted_file_is_replaced(work_dir, server) -> None:
    fake = server({"https://a/w": PAYLOAD})
    path = _ensure(work_dir, _mf("https://a/w"))
    path.write_bytes(b"\0" * len(PAYLOAD))  # same size, wrong content, new mtime
    _ensure(work_dir, _mf("https://a/w"), force=True)
    assert path.read_bytes() == PAYLOAD and len(fake.requests) == 2


def test_offline_raises_a_clear_error(work_dir, server) -> None:
    server({"https://a/w": urllib.error.URLError("nodename nor servname provided")})
    with pytest.raises(DownloadError, match="could not download weights.bin"):
        _ensure(work_dir, _mf("https://a/w"))
    assert not (work_dir / "m" / "weights.bin").exists()


def test_ensure_model_reports_overall_progress(work_dir, server) -> None:
    server({"https://a/1": PAYLOAD, "https://a/2": PAYLOAD})
    spec = ModelSpec(id="toy", title="Toy", arch="demucs",
                     files=(ModelFile("one.bin", len(PAYLOAD), SHA, ("https://a/1",)),
                            ModelFile("two.bin", len(PAYLOAD), SHA, ("https://a/2",))),
                     sources=("vocals",), licence="test", homepage="")
    seen: list[float] = []
    paths = ensure_model(work_dir, spec, force_verify=False, progress=lambda f, m: seen.append(f),
                         log=lambda m, lvl="info": None)
    assert [p.name for p in paths] == ["one.bin", "two.bin"]
    assert (work_dir / "separation" / "toy" / "two.bin").is_file()
    assert seen == sorted(seen) and seen[-1] == pytest.approx(1.0)


def test_damaged_file_with_downloads_disabled_fails_clearly(work_dir, server) -> None:
    fake = server({"https://a/w": PAYLOAD})
    path = _ensure(work_dir, _mf("https://a/w"))
    path.write_bytes(b"\0" * 10)
    with pytest.raises(DownloadError, match="downloads are disabled"):
        ensure_file(work_dir, work_dir / "m", _mf("https://a/w"), Manifest(work_dir), force_verify=False,
                    progress=lambda f, m: None, log=lambda m, lvl="info": None, allow_download=False)
    assert len(fake.requests) == 1


def test_complete_leftover_partial_is_recovered_without_downloading(work_dir, server) -> None:
    """Killed between download and rename: the next run verifies and keeps the file."""
    fake = server({"https://a/w": PAYLOAD})
    (work_dir / "m").mkdir()
    (work_dir / "m" / "weights.bin.partial").write_bytes(PAYLOAD)
    logs: list = []
    path = _ensure(work_dir, _mf("https://a/w"), logs=logs)
    assert path.read_bytes() == PAYLOAD and fake.requests == []
    assert not (work_dir / "m" / "weights.bin.partial").exists()
    assert any("recovered" in m for _, m in logs)


def test_corrupted_complete_leftover_does_not_condemn_the_only_mirror(work_dir, server) -> None:
    """A full-size leftover with the wrong bytes used to be blamed on the mirror (no request
    was even made), failing the download whenever the file has a single source."""
    fake = server({"https://a/w": PAYLOAD})
    (work_dir / "m").mkdir()
    (work_dir / "m" / "weights.bin.partial").write_bytes(b"\0" * len(PAYLOAD))
    path = _ensure(work_dir, _mf("https://a/w"))
    assert path.read_bytes() == PAYLOAD and fake.requests == [("https://a/w", None)]


def test_resumed_download_with_a_stale_start_is_fetched_again_from_scratch(work_dir, server) -> None:
    """A partial left by an older upload (or another mirror) + this mirror's tail fails the
    hash; the same mirror is then asked for the whole file instead of being skipped."""
    fake = server({"https://a/w": PAYLOAD})
    (work_dir / "m").mkdir()
    (work_dir / "m" / "weights.bin.partial").write_bytes(b"\xff" * 300_000)
    logs: list = []
    path = _ensure(work_dir, _mf("https://a/w"), logs=logs)
    assert path.read_bytes() == PAYLOAD
    assert fake.requests == [("https://a/w", "bytes=300000-"), ("https://a/w", None)]
    assert any("resumed download failed verification" in m for _, m in logs)


def test_a_mirror_serving_the_wrong_file_is_skipped_after_one_fresh_download(work_dir, server) -> None:
    fake = server({"https://bad/w": b"x" * len(PAYLOAD)})
    with pytest.raises(DownloadError, match="SHA-256 mismatch"):
        _ensure(work_dir, _mf("https://bad/w"))
    assert fake.requests == [("https://bad/w", None)]
    assert not (work_dir / "m" / "weights.bin.partial").exists()
