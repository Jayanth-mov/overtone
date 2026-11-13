"""HTTP API through TestClient: upload, song CRUD, processing, events, media, score, exports, SPA."""

from __future__ import annotations

import base64
import io
import json
import threading
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from overtone.api import create_app
from overtone.config import Settings
from overtone.schema import PeaksResponse, Score, Song, SpectrogramMeta, SystemInfo

from .conftest import ffmpeg_encode, make_wav, wait_for


@pytest.fixture
def client(settings: Settings) -> Iterator[TestClient]:
    with TestClient(create_app(settings)) as c:
        yield c


def upload(client: TestClient, path: Path, name: str | None = None, **fields: str):  # type: ignore[no-untyped-def]
    with open(path, "rb") as fh:
        return client.post("/api/songs", files={"file": (name or path.name, fh, "application/octet-stream")},
                           data=fields)


def wait_ready(client: TestClient, song_id: str, timeout: float = 60.0) -> dict:
    def ready() -> dict | None:
        song = client.get(f"/api/songs/{song_id}").json()
        return song if song["status"] in ("ready", "error") else None

    return wait_for(ready, timeout=timeout, interval=0.1)  # type: ignore[return-value]


@pytest.fixture
def ready_song(client: TestClient, tmp_path: Path) -> dict:
    src = make_wav(tmp_path / "Fake Plastic Song.wav", seconds=3.0)
    res = upload(client, src, quality="fast", language="en")
    assert res.status_code == 201, res.text
    return wait_ready(client, res.json()["id"])


# --------------------------------------------------------------------------- basics


def test_health_and_system(client: TestClient) -> None:
    assert client.get("/api/health").json() == {"ok": True, "version": "0.1.0"}
    info = SystemInfo.model_validate(client.get("/api/system").json())
    assert info.disk_free_bytes > 0 and info.disk_total_bytes >= info.disk_free_bytes
    assert set(info.tools) >= {"separate", "rhythm", "harmony", "vocals", "notes", "ffmpeg", "ffprobe"}
    assert info.tools["rhythm"].available and info.tools["ffmpeg"].available
    assert set(info.models) == {"separate", "rhythm", "harmony", "vocals", "notes"}
    assert client.get("/api/songs").json() == []


def test_unknown_routes_and_songs_are_json_404(client: TestClient) -> None:
    for url in ("/api/nope", "/api/songs/missing-abc123", "/api/songs/missing-abc123/score",
                "/api/songs/missing-abc123/audio/mix", "/api/songs/missing-abc123/peaks/mix",
                "/api/songs/missing-abc123/spectrogram/mix", "/api/songs/Bad..Id/analysis/beats"):
        res = client.get(url)
        assert res.status_code == 404, url
        assert isinstance(res.json()["detail"], str), url
    assert client.delete("/api/songs/missing-abc123").status_code == 404
    assert client.post("/api/songs/missing-abc123/process", json={}).status_code == 404
    assert client.post("/api/songs/missing-abc123/cancel").status_code == 404


# --------------------------------------------------------------------------- upload


def test_upload_and_pipeline(client: TestClient, ready_song: dict) -> None:
    song = Song.model_validate(ready_song)
    assert song.status == "ready" and song.title == "Fake Plastic Song" and song.filename == "Fake Plastic Song.wav"
    assert song.id.startswith("fake-plastic-song-")
    assert song.options.quality == "fast" and song.options.language == "en"
    assert all(st.status == "done" for st in song.stages.values())
    assert song.stems == ["vocals", "drums", "bass", "guitar", "piano", "other"] and song.has_score
    listed = client.get("/api/songs").json()
    assert [s["id"] for s in listed] == [song.id]


def test_upload_reads_tags_and_unicode_names(client: TestClient, tmp_path: Path) -> None:
    src = make_wav(tmp_path / "x.wav", seconds=2.0)
    mp3 = ffmpeg_encode(src, tmp_path / "t.mp3", "-c:a", "libmp3lame", "-metadata", "title=Tagged Title",
                        "-metadata", "artist=Tag Artist")
    res = upload(client, mp3, name="whatever.mp3")
    assert res.status_code == 201, res.text
    body = res.json()
    assert (body["title"], body["artist"], body["filename"]) == ("Tagged Title", "Tag Artist", "whatever.mp3")
    assert body["status"] in ("queued", "processing")
    res = upload(client, src, name="Café – Ünïcode 日本.wav")
    assert res.status_code == 201, res.text
    assert res.json()["title"] == "Café – Ünïcode 日本" and res.json()["id"].startswith("cafe-unicode-")
    assert res.json()["filename"] == "Café – Ünïcode 日本.wav"
    flac = ffmpeg_encode(src, tmp_path / "f.flac", "-c:a", "flac")
    assert upload(client, flac, name="C:\\Users\\me\\Music\\song.flac").json()["filename"] == "song.flac"
    for song in client.get("/api/songs").json():
        wait_ready(client, song["id"])


def test_upload_validation(client: TestClient, settings: Settings, tmp_path: Path) -> None:
    good = make_wav(tmp_path / "good.wav", seconds=1.5)
    text = tmp_path / "notes.txt"
    text.write_text("not audio")
    fake_mp3 = tmp_path / "fake.mp3"
    fake_mp3.write_bytes(b"\x00garbage" * 400)
    empty = tmp_path / "empty.wav"
    empty.write_bytes(b"")
    assert upload(client, text).status_code == 415
    res = upload(client, fake_mp3)
    assert res.status_code == 415 and "Could not read audio" in res.json()["detail"]
    assert upload(client, empty).status_code == 400
    assert client.post("/api/songs", data={"quality": "best"}, files={"other": ("a.txt", b"x")}).status_code == 400
    assert client.post("/api/songs", json={"file": "x"}).status_code == 415
    res = upload(client, good, quality="ultra")
    assert res.status_code == 422 and "quality" in res.json()["detail"]
    assert upload(client, good, language="english please").status_code == 422
    short = make_wav(tmp_path / "short.wav", seconds=0.3)
    assert upload(client, short).status_code == 422
    # nothing was created, and nothing was left behind in the incoming folder
    assert client.get("/api/songs").json() == []
    incoming = settings.data_dir / "songs" / ".incoming"
    assert not [p for p in incoming.iterdir() if not p.name.startswith("._")]


def test_upload_size_limit(settings: Settings, tmp_path: Path) -> None:
    with TestClient(create_app(settings.with_(max_upload_bytes=50_000))) as c:
        big = make_wav(tmp_path / "big.wav", seconds=2.0)  # ~350 KB
        res = upload(c, big)
        assert res.status_code == 413 and "too large" in res.json()["detail"]
        assert c.get("/api/songs").json() == []


def test_upload_rejects_too_long_songs(settings: Settings, tmp_path: Path) -> None:
    with TestClient(create_app(settings.with_(max_duration_s=2.0))) as c:
        res = upload(c, make_wav(tmp_path / "long.wav", seconds=3.0))
        assert res.status_code == 422 and "too long" in res.json()["detail"]


# --------------------------------------------------------------------------- song routes


def test_patch_rebuilds_score(client: TestClient, ready_song: dict) -> None:
    sid = ready_song["id"]
    before = ready_song["stages"]["score"]["finished_at"]
    res = client.patch(f"/api/songs/{sid}", json={"title": "  New Title ", "artist": "Me"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["title"] == "New Title" and body["artist"] == "Me"
    assert body["stages"]["score"]["message"].startswith("Updated after your edits")
    assert body["stages"]["score"]["finished_at"] > before
    assert client.get(f"/api/songs/{sid}/score").json()["title"] == "New Title"
    res = client.patch(f"/api/songs/{sid}", json={"overrides": {"tempo_multiplier": 2, "downbeat_shift": 1,
                                                                "key": {"tonic": "A", "mode": "minor"}}})
    assert res.status_code == 200, res.text
    assert res.json()["overrides"]["tempo_multiplier"] == 2
    assert client.patch(f"/api/songs/{sid}", json={"overrides": {"tempo_multiplier": 3}}).status_code == 422
    assert client.patch(f"/api/songs/{sid}", json={"colour": "red"}).status_code == 422
    assert client.patch(f"/api/songs/{sid}", json={"title": ""}).status_code == 422
    res = client.patch(f"/api/songs/{sid}", json={"options": {"quality": "best", "language": None}})
    assert res.json()["options"] == {"quality": "best", "language": None}
    assert client.patch(f"/api/songs/{sid}", json={"artist": None}).json()["artist"] is None


def test_patch_merges_partial_options_and_overrides(client: TestClient, ready_song: dict) -> None:
    sid = ready_song["id"]
    edits = {"chord_edits": [{"tick": 0, "symbol": "Am"}], "lyric_edits": [{"note_tick": 480, "text": "la"}],
             "key": {"tonic": "D", "mode": "major"}}
    assert client.patch(f"/api/songs/{sid}", json={"overrides": edits}).status_code == 200
    body = client.patch(f"/api/songs/{sid}", json={"overrides": {"beats_per_bar": 4}}).json()  # 4/4 already
    ov = body["overrides"]
    assert ov["beats_per_bar"] == 4 and ov["tempo_multiplier"] == 1
    assert ov["chord_edits"] == edits["chord_edits"] and ov["lyric_edits"] == edits["lyric_edits"]
    assert ov["key"] == {"tonic": "D", "mode": "major"}
    body = client.patch(f"/api/songs/{sid}", json={"overrides": {"key": None, "beats_per_bar": None}}).json()
    assert body["overrides"]["key"] is None and body["overrides"]["beats_per_bar"] is None
    assert body["overrides"]["chord_edits"] == edits["chord_edits"]
    body = client.patch(f"/api/songs/{sid}", json={"options": {"language": "fr"}}).json()
    assert body["options"] == {"quality": "fast", "language": "fr"}  # quality kept
    assert client.patch(f"/api/songs/{sid}", json={"options": {"language": "../../x"}}).status_code == 422


def test_patch_overrides_is_a_strict_partial(client: TestClient, ready_song: dict) -> None:
    """SongPatch.overrides is Partial<ScoreOverrides>: unknown fields and nulls for required ones are refused."""
    sid = ready_song["id"]
    url = f"/api/songs/{sid}"
    assert client.patch(url, json={"overrides": {"chord_edits": [{"tick": 960, "symbol": "Am"}]}}).status_code == 200
    for bad in ({"tempo": 2}, {"tempo_multiplier": None}, {"downbeat_shift": None}, {"chord_edits": None},
                {"lyric_edits": None}, {"chord_edits": [{"tick": 0, "symbol": "C", "colour": "red"}]},
                {"key": {"tonic": "C"}}):
        res = client.patch(url, json={"overrides": bad})
        assert res.status_code == 422, (bad, res.text)
    ov = client.get(url).json()["overrides"]  # nothing of the refused patches was applied
    assert ov == {"tempo_multiplier": 1, "downbeat_shift": 0, "beats_per_bar": None, "key": None,
                  "chord_edits": [{"tick": 960, "symbol": "Am"}], "lyric_edits": []}
    ov = client.patch(url, json={"overrides": {"downbeat_shift": 0}}).json()["overrides"]
    assert ov["chord_edits"] == [{"tick": 960, "symbol": "Am"}]


def test_new_beat_grid_carries_the_edits_along(client: TestClient, ready_song: dict, settings: Settings) -> None:
    """Edits are keyed by ticks: a tempo/downbeat/meter fix renumbers the ticks, so the saved edits move
    with it and stay on the same music; without a score to map them through they are cleared."""
    sid = ready_song["id"]
    url = f"/api/songs/{sid}"
    note = client.get(f"{url}/score").json()["melody"][3]  # fake melody: one note per beat
    assert note["tick"] == 1440
    client.patch(url, json={"overrides": {"chord_edits": [{"tick": 960, "symbol": "Am"}],
                                          "lyric_edits": [{"note_tick": 1440, "text": "zing"}]}})
    before = client.get(f"{url}/score").json()
    am = [c["start_s"] for c in before["chords"] if c["symbol"] == "Am"]
    assert am == [pytest.approx(1.0, abs=1e-3)]

    ov = client.patch(url, json={"overrides": {"tempo_multiplier": 2}}).json()["overrides"]
    assert ov["tempo_multiplier"] == 2
    assert ov["chord_edits"] == [{"tick": 1920, "symbol": "Am"}] and ov["lyric_edits"] == [{"note_tick": 2880,
                                                                                            "text": "zing"}]
    after = client.get(f"{url}/score").json()
    assert [c["start_s"] for c in after["chords"] if c["symbol"] == "Am"] == pytest.approx(am, abs=1e-3)
    assert [n["start_s"] for n in after["melody"] if n["lyric"] == "zing"] == [note["start_s"]]

    (settings.data_dir / "songs" / sid / "score.json").unlink()
    ov = client.patch(url, json={"overrides": {"tempo_multiplier": 1}}).json()["overrides"]
    assert ov["tempo_multiplier"] == 1 and ov["chord_edits"] == [] and ov["lyric_edits"] == []


def test_delete_while_processing(settings: Settings, tmp_path: Path) -> None:
    pidfile = tmp_path / "pids"
    s = settings.with_(extra_tool_env={"FAKE_MODE_SEPARATE": "hang", "FAKE_PIDFILE": str(pidfile)})
    with TestClient(create_app(s)) as c:
        first = upload(c, make_wav(tmp_path / "one.wav", seconds=1.5)).json()
        second = upload(c, make_wav(tmp_path / "two.wav", seconds=1.5)).json()
        assert c.get(f"/api/songs/{second['id']}").json()["status"] == "queued"
        wait_for(pidfile.exists, timeout=30)
        tool_pid = int(pidfile.read_text().split()[0])
        res = c.delete(f"/api/songs/{first['id']}")
        assert res.status_code == 204
        assert c.get(f"/api/songs/{first['id']}").status_code == 404
        assert not (s.data_dir / "songs" / first["id"]).exists()
        wait_for(lambda: not _pid_alive(tool_pid), timeout=10)
        # the worker moved on to the next song, which hangs in separate too: cancel it there
        wait_for(lambda: c.get(f"/api/songs/{second['id']}").json()["stages"]["separate"]["status"] == "running",
                 timeout=30)
        after = c.post(f"/api/songs/{second['id']}/cancel").json()
        assert after["status"] == "ready" and after["stages"]["separate"]["error"] == "Cancelled"


def _pid_alive(pid: int) -> bool:
    import os
    import subprocess

    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    stat = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return bool(stat) and not stat.startswith("Z")


def test_process_and_cancel(client: TestClient, ready_song: dict) -> None:
    sid = ready_song["id"]
    res = client.post(f"/api/songs/{sid}/process", json={"stages": ["harmony"], "force": True})
    assert res.status_code == 200
    assert res.json()["stages"]["harmony"]["status"] in ("pending", "running", "done")
    after = wait_ready(client, sid)
    assert after["stages"]["harmony"]["finished_at"] > ready_song["stages"]["harmony"]["finished_at"]
    assert client.post(f"/api/songs/{sid}/process", json={"stages": ["bogus"]}).status_code == 422
    assert client.post(f"/api/songs/{sid}/process").status_code == 200  # empty body = whole pipeline
    wait_ready(client, sid)
    res = client.post(f"/api/songs/{sid}/cancel")  # nothing running: harmless
    assert res.status_code == 200 and res.json()["status"] == "ready"


def test_delete(client: TestClient, ready_song: dict, settings: Settings) -> None:
    sid = ready_song["id"]
    assert client.delete(f"/api/songs/{sid}").status_code == 204
    assert client.get(f"/api/songs/{sid}").status_code == 404
    assert not (settings.data_dir / "songs" / sid).exists()
    assert client.get("/api/songs").json() == []


# --------------------------------------------------------------------------- media


def test_audio_range_requests(client: TestClient, ready_song: dict, settings: Settings) -> None:
    sid = ready_song["id"]
    wav = (settings.data_dir / "songs" / sid / "audio.wav").read_bytes()
    full = client.get(f"/api/songs/{sid}/audio/mix")
    assert full.status_code == 200 and full.content == wav
    assert full.headers["content-type"] == "audio/wav" and full.headers["accept-ranges"] == "bytes"
    head = client.get(f"/api/songs/{sid}/audio/mix", headers={"Range": "bytes=0-43"})
    assert head.status_code == 206 and head.content == wav[:44]
    assert head.headers["content-range"] == f"bytes 0-43/{len(wav)}"
    assert head.content[:4] == b"RIFF" and head.content[36:40] == b"data"
    tail = client.get(f"/api/songs/{sid}/audio/mix", headers={"Range": "bytes=-100"})
    assert tail.status_code == 206 and tail.content == wav[-100:]
    middle = client.get(f"/api/songs/{sid}/audio/mix", headers={"Range": "bytes=1000-"})
    assert middle.status_code == 206 and middle.content == wav[1000:]
    assert client.get(f"/api/songs/{sid}/audio/mix", headers={"Range": f"bytes={len(wav) + 10}-"}).status_code == 416
    multi = client.get(f"/api/songs/{sid}/audio/mix", headers={"Range": "bytes=0-9,100-109"})
    assert multi.status_code == 206 and multi.headers["content-type"].startswith("multipart/byteranges")
    hd = client.head(f"/api/songs/{sid}/audio/mix")
    assert hd.status_code == 200 and int(hd.headers["content-length"]) == len(wav) and hd.content == b""
    etag = full.headers["etag"]
    assert client.get(f"/api/songs/{sid}/audio/mix", headers={"If-None-Match": etag}).status_code == 304
    stem = client.get(f"/api/songs/{sid}/audio/stems/vocals", headers={"Range": "bytes=0-99"})
    assert stem.status_code == 206 and len(stem.content) == 100
    assert int(stem.headers["content-range"].split("/")[1]) == len(wav)  # sample-aligned: same size as the mix
    assert client.get(f"/api/songs/{sid}/audio/stems/kazoo").status_code == 404
    assert client.get(f"/api/songs/{sid}/audio/stems/mix").status_code == 404


def test_peaks(client: TestClient, ready_song: dict) -> None:
    sid = ready_song["id"]
    for name in ("mix", "vocals", "bass"):
        res = client.get(f"/api/songs/{sid}/peaks/{name}")
        assert res.status_code == 200, name
        peaks = PeaksResponse.model_validate(res.json())
        assert peaks.samples_per_bin == 256 and peaks.channels == 2 and peaks.sample_rate == 44100
        assert len(base64.b64decode(peaks.data)) == peaks.length * peaks.channels * 2
    assert client.get(f"/api/songs/{sid}/peaks/kazoo").status_code == 404
    # while ingest (re)runs, the mix's derived media belong to the worker
    lib = client.app.state.services.library  # type: ignore[attr-defined]
    lib.update(sid, lambda s: setattr(s.stages["ingest"], "status", "running"))
    res = client.get(f"/api/songs/{sid}/peaks/mix")
    assert res.status_code == 404 and "still being prepared" in res.json()["detail"]
    assert client.get(f"/api/songs/{sid}/spectrogram/mix").status_code == 404
    assert client.get(f"/api/songs/{sid}/peaks/vocals").status_code == 200  # stems are unaffected
    lib.update(sid, lambda s: setattr(s.stages["ingest"], "status", "done"))


def test_spectrogram(client: TestClient, ready_song: dict, settings: Settings) -> None:
    sid = ready_song["id"]
    meta = SpectrogramMeta.model_validate(client.get(f"/api/songs/{sid}/spectrogram/mix").json())
    assert meta.scale == "log" and meta.px_per_second == 100 and meta.tiles == 1
    tile = client.get(f"/api/songs/{sid}/spectrogram/mix/0.png")
    assert tile.status_code == 200 and tile.headers["content-type"] == "image/png"
    assert Image.open(io.BytesIO(tile.content)).size == (meta.tile_width, meta.height)
    assert client.get(f"/api/songs/{sid}/spectrogram/mix/1.png").status_code == 404
    assert client.get(f"/api/songs/{sid}/spectrogram/mix/x.png").status_code == 404
    # stems render lazily on first request, then come from the cache
    stem_dir = settings.data_dir / "songs" / sid / "spectrogram" / "piano"
    assert not stem_dir.exists()
    assert client.get(f"/api/songs/{sid}/spectrogram/piano").status_code == 200
    assert (stem_dir / "0.png").is_file()
    assert client.get(f"/api/songs/{sid}/spectrogram/piano/0.png").status_code == 200
    assert client.get(f"/api/songs/{sid}/spectrogram/kazoo").status_code == 404


def test_score_analysis_and_exports(client: TestClient, ready_song: dict) -> None:
    sid = ready_song["id"]
    score = Score.model_validate(client.get(f"/api/songs/{sid}/score").json())
    assert score.song_id == sid and score.bars
    beats = client.get(f"/api/songs/{sid}/analysis/beats").json()
    assert beats["beats"][:3] == [0.0, 0.5, 1.0] and beats["tool"]["name"] == "rhythm"
    for name in ("sections", "chords", "key", "melody", "lyrics", "notes.piano", "notes.bass", "separation"):
        assert client.get(f"/api/songs/{sid}/analysis/{name}").status_code == 200, name
    assert client.get(f"/api/songs/{sid}/analysis/notes.drums").status_code == 404
    assert client.get(f"/api/songs/{sid}/analysis/..%2Fsong").status_code == 404
    assert client.get(f"/api/songs/{sid}/analysis/song").status_code == 404
    cp = client.get(f"/api/songs/{sid}/export/chordpro")
    assert cp.status_code == 200 and cp.headers["content-type"].startswith("text/plain")
    assert "attachment" in cp.headers["content-disposition"] and ".cho" in cp.headers["content-disposition"]
    for fmt, magic in (("midi", b"MThd"), ("musicxml", b"<?xml")):
        res = client.get(f"/api/songs/{sid}/export/{fmt}")
        assert res.status_code in (200, 501), fmt  # 501 while the score builder's exporter is a stub
        if res.status_code == 200:
            assert res.content.lstrip()[:5].startswith(magic[:4]), fmt
    assert client.get(f"/api/songs/{sid}/export/pdf").status_code == 404

    # ChordPro as the chart shows it: transposed, capo shapes, triads only
    key = score.key.tonic + ("m" if score.key.mode == "minor" else "")
    assert f"{{key: {key}}}\n" in cp.text and "{capo:" not in cp.text
    shown = client.get(f"/api/songs/{sid}/export/chordpro", params={"transpose": 2, "capo": 2, "simple": "true"})
    assert shown.status_code == 200, shown.text
    assert "{capo: 2}\n" in shown.text and f"{{key: {key}}}\n" not in shown.text
    for bad in ({"capo": 13}, {"transpose": 13}, {"transpose": "x"}):
        assert client.get(f"/api/songs/{sid}/export/chordpro", params=bad).status_code == 422, bad
    assert client.get(f"/api/songs/{sid}/export/midi", params={"transpose": 1}).status_code == 422


def test_score_404_before_it_exists(client: TestClient, settings: Settings, tmp_path: Path) -> None:
    tools = tmp_path / "no-tools"
    tools.mkdir()
    with TestClient(create_app(settings.with_(tools_dir=tools, data_dir=tmp_path / "d2"))) as c:
        res = upload(c, make_wav(tmp_path / "a.wav", seconds=1.5))
        song = wait_ready(c, res.json()["id"])
        # no tools at all: every analysis is skipped, the score is still built from the default grid
        assert song["stages"]["rhythm"]["status"] == "skipped"
        assert song["stages"]["score"]["status"] == "done"
        assert c.get(f"/api/songs/{song['id']}/analysis/beats").status_code == 404


# --------------------------------------------------------------------------- events


def _read_events(lines: Iterator[str], count: int) -> list[dict]:
    out = []
    for line in lines:
        if line.startswith("data: "):
            out.append(json.loads(line[6:]))
            if len(out) >= count:
                break
    return out


def test_events_stream(client: TestClient, ready_song: dict) -> None:
    sid = ready_song["id"]
    with client.stream("GET", "/api/events") as res:
        assert res.status_code == 200 and res.headers["content-type"].startswith("text/event-stream")
        lines = res.iter_lines()
        assert next(lines) == "retry: 2000"
        snapshot = _read_events(lines, 1)
        assert snapshot[0]["type"] == "song" and snapshot[0]["song"]["id"] == sid
        # an update from another thread reaches the open stream
        threading.Thread(target=lambda: client.patch(f"/api/songs/{sid}", json={"artist": "Live"})).start()
        update = _read_events(lines, 1)[0]
        assert update["type"] == "song" and update["song"]["artist"] == "Live"
        # keep-alive pings arrive while idle (sse_ping_s = 0.3 in tests)
        for line in lines:
            if line.startswith(": ping"):
                break


def test_events_cover_processing_and_delete(client: TestClient, ready_song: dict) -> None:
    sid = ready_song["id"]
    with client.stream("GET", "/api/events") as res:
        lines = res.iter_lines()
        _read_events(lines, 1)  # snapshot
        threading.Thread(target=lambda: client.post(f"/api/songs/{sid}/process",
                                                    json={"stages": ["separate"], "force": True})).start()
        seen: list[dict] = []
        for line in lines:
            if line.startswith("data: "):
                seen.append(json.loads(line[6:]))
                if seen[-1]["type"] == "song" and seen[-1]["song"]["status"] == "ready" and len(seen) > 2:
                    break
        assert any(e["type"] == "stage" and e["stage"] == "separate" for e in seen)
        assert any(e["type"] == "song" and e["song"]["stages"]["separate"]["status"] == "running" for e in seen)
        threading.Thread(target=lambda: client.delete(f"/api/songs/{sid}")).start()
        for line in lines:
            if line.startswith("data: ") and json.loads(line[6:])["type"] == "deleted":
                assert json.loads(line[6:]) == {"type": "deleted", "song_id": sid}
                break


# --------------------------------------------------------------------------- frontend


def test_frontend_spa_serving(settings: Settings) -> None:
    dist = settings.frontend_dist
    with TestClient(create_app(settings)) as c:
        res = c.get("/")
        assert res.status_code == 503 and "npm run build" in res.text  # not built yet
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html><title>Overtone</title>")
    (dist / "assets" / "app-123.js").write_text("console.log(1)")
    (dist / "favicon.svg").write_text("<svg/>")
    (dist / "._index.html").write_bytes(b"\x00\x05\x16\x07appledouble")
    with TestClient(create_app(settings)) as c:
        for url in ("/", "/library", "/songs/abc/sheet"):
            res = c.get(url)
            assert res.status_code == 200 and "<title>Overtone</title>" in res.text, url
            assert res.headers["cache-control"] == "no-cache"
        js = c.get("/assets/app-123.js")
        assert js.status_code == 200 and "javascript" in js.headers["content-type"]
        assert "immutable" in js.headers["cache-control"]
        assert c.get("/favicon.svg").status_code == 200
        assert c.get("/assets/missing-999.js").status_code == 404
        assert c.get("/._index.html").status_code == 404
        assert c.get("/api/unknown").json() == {"detail": "No API route /api/unknown"}
        assert c.head("/").status_code == 200


# --------------------------------------------------------------------------- aborted upload


async def test_aborted_upload_leaves_nothing_behind(settings: Settings, tmp_path: Path) -> None:
    from fastapi import HTTPException
    from starlette.requests import Request

    from overtone.api.upload import receive_upload
    from overtone.library import Library

    lib = Library(settings.data_dir)
    lib.open()
    body = (b'--XyZ\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n'
            b"Content-Type: audio/wav\r\n\r\n" + b"\x00" * 70000)
    messages = [{"type": "http.request", "body": body[:40000], "more_body": True},
                {"type": "http.request", "body": body[40000:], "more_body": True},
                {"type": "http.disconnect"}]

    async def receive() -> dict:
        return messages.pop(0)

    scope = {"type": "http", "method": "POST", "path": "/api/songs", "query_string": b"",
             "headers": [(b"content-type", b"multipart/form-data; boundary=XyZ")]}
    with pytest.raises(HTTPException) as exc:
        await receive_upload(Request(scope, receive), lib, max_bytes=10_000_000)
    assert exc.value.status_code == 400 and "cancelled" in str(exc.value.detail)
    assert not [p for p in lib.incoming_dir.iterdir() if not p.name.startswith("._")]


def test_unusable_range_headers_are_ignored(client: TestClient, ready_song: dict, settings: Settings) -> None:
    """RFC 9110 §14.2: an unknown range unit MUST be ignored, an invalid range set MAY be; a
    plain-text 400 would make a media element give up on the file."""
    sid = ready_song["id"]
    wav = (settings.data_dir / "songs" / sid / "audio.wav").read_bytes()
    for value in ("items=0-5", "bytes=abc", "bytes=9-2", "bytes", "bytes=-", "bytes=1-2;3"):
        res = client.get(f"/api/songs/{sid}/audio/mix", headers={"Range": value})
        assert res.status_code == 200 and res.content == wav, value
    ok = client.get(f"/api/songs/{sid}/audio/mix", headers={"Range": "bytes = 4-7 , 10-11"})
    assert ok.status_code == 206
    assert client.get(f"/api/songs/{sid}/audio/mix", headers={"Range": "bytes=0-3"}).content == wav[:4]
    res = client.get(f"/api/songs/{sid}/audio/mix", headers={"Range": f"bytes={len(wav)}-"})
    assert res.status_code == 416 and res.headers["content-range"] == f"bytes */{len(wav)}"


def test_system_finds_models_in_the_tools_own_folders(settings: Settings) -> None:
    """Without a setup record, models are found where each tool keeps them (separate: models/separation)."""
    (settings.models_dir / "separation" / "htdemucs").mkdir(parents=True)
    (settings.models_dir / "separation" / "htdemucs" / "w.th").write_bytes(b"\x00" * 3000)
    with TestClient(create_app(settings)) as c:
        models = c.get("/api/system").json()["models"]
    assert models["separate"] == {"present": True, "path": str(settings.models_dir / "separation"),
                                  "size_bytes": 3000}
    assert models["notes"]["present"] is False


def test_an_empty_model_folder_is_not_counted_as_present(settings: Settings) -> None:
    """A download that has just started leaves empty folders: not usable weights yet."""
    (settings.models_dir / "notes" / "basic_pitch").mkdir(parents=True)
    (settings.models_dir / "notes" / "basic_pitch" / ".lock").write_bytes(b"")
    with TestClient(create_app(settings)) as c:
        assert c.get("/api/system").json()["models"]["notes"] == {"present": False, "path": None,
                                                                   "size_bytes": None}
