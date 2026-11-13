"""Song library: ids, folders, atomic song.json writes, validation, listing, deletion."""

from __future__ import annotations

import json
import threading
from pathlib import Path

import pytest
from pydantic import ValidationError

from overtone.library import Library, SongNotFound
from overtone.schema import Song, SongOptions
from overtone.util import (
    atomic_write_json,
    is_valid_song_id,
    loads_strict,
    new_song_id,
    rmtree,
    safe_download_name,
    slugify,
    title_from_filename,
)


def _create(lib: Library, tmp_path: Path, title: str = "My Song", filename: str = "My Song.mp3") -> Song:
    upload = lib.new_incoming_path(Path(filename).suffix)
    upload.write_bytes(b"fake audio bytes")
    return lib.create(upload=upload, filename=filename, title=title, artist="Someone", duration_s=12.5, channels=1,
                      size_bytes=16, options=SongOptions(quality="fast", language="en"))


def test_slugs_and_ids() -> None:
    assert slugify("Hello, World!") == "hello-world"
    assert slugify("Café – Ünïcode 日本") == "cafe-unicode"
    assert slugify("日本語") == "song"
    assert len(slugify("a" * 30 + " " + "b" * 30)) <= 40
    sid = new_song_id("Bohemian Rhapsody (Remastered 2011)")
    assert sid.startswith("bohemian-rhapsody-remastered-2011-")
    assert is_valid_song_id(sid)
    for bad in ("", "../etc", "a/b", "UPPER", "-lead", "trail-", "a" * 81, "x.y"):
        assert not is_valid_song_id(bad), bad
    assert title_from_filename("my_great__song.final.mp3") == "my great song.final"
    assert safe_download_name('AC/DC: "Back"', ".mid") == "AC DC Back.mid"


def test_create_get_list(tmp_path: Path) -> None:
    lib = Library(tmp_path / "data")
    lib.open()
    song = _create(lib, tmp_path)
    folder = lib.song_dir(song.id)
    assert folder.is_dir()
    assert (folder / "original.mp3").read_bytes() == b"fake audio bytes"
    for sub in ("stems", "analysis", "peaks", "spectrogram", "logs"):
        assert (folder / sub).is_dir()
    on_disk = Song.model_validate(loads_strict((folder / "song.json").read_bytes()))
    assert on_disk == song
    assert song.status == "queued" and song.channels == 1 and song.options.quality == "fast"
    assert set(song.stages) == {"ingest", "rhythm", "separate", "harmony", "melody", "lyrics", "notes", "score"}
    assert all(s.status == "pending" for s in song.stages.values())
    assert lib.get(song.id) == song
    # newest first
    second = _create(lib, tmp_path, title="Another")
    assert [s.id for s in lib.list()] == [second.id, song.id]
    # no temp files or incoming leftovers
    assert not [p.name for p in folder.iterdir() if ".tmp-" in p.name]
    assert not [p for p in lib.incoming_dir.iterdir() if not p.name.startswith("._")]


def test_get_returns_copies(tmp_path: Path) -> None:
    lib = Library(tmp_path / "data")
    lib.open()
    song = _create(lib, tmp_path)
    copy = lib.get(song.id)
    copy.title = "mutated"
    copy.stages["ingest"].status = "done"
    assert lib.get(song.id).title == "My Song"
    assert lib.get(song.id).stages["ingest"].status == "pending"


def test_update_validates_and_persists(tmp_path: Path) -> None:
    lib = Library(tmp_path / "data")
    lib.open()
    song = _create(lib, tmp_path)
    seen: list[str] = []
    updated = lib.update(song.id, lambda s: setattr(s, "title", "Renamed"), notify=lambda s: seen.append(s.title))
    assert updated.title == "Renamed" and seen == ["Renamed"]
    assert json.loads((lib.song_dir(song.id) / "song.json").read_text())["title"] == "Renamed"

    def bad(s: Song) -> None:
        s.stages["ingest"].progress = 7.0  # outside 0..1

    with pytest.raises(ValidationError):
        lib.update(song.id, bad)
    assert lib.get(song.id).stages["ingest"].progress == 0.0  # unchanged in memory
    on_disk = json.loads((lib.song_dir(song.id) / "song.json").read_text())
    assert on_disk["stages"]["ingest"]["progress"] == 0.0  # and on disk

    # persist=False keeps the change in memory until flush()
    lib.update(song.id, lambda s: setattr(s, "title", "Later"), persist=False)
    assert json.loads((lib.song_dir(song.id) / "song.json").read_text())["title"] == "Renamed"
    lib.flush()
    assert json.loads((lib.song_dir(song.id) / "song.json").read_text())["title"] == "Later"


def test_concurrent_updates_do_not_lose_changes(tmp_path: Path) -> None:
    lib = Library(tmp_path / "data")
    lib.open()
    song = _create(lib, tmp_path)

    def bump(name: str) -> None:
        for _ in range(25):
            lib.update(song.id, lambda s: setattr(s.stages[name], "progress", min(1.0, s.stages[name].progress + 0.01)))

    threads = [threading.Thread(target=bump, args=(n,)) for n in ("rhythm", "harmony", "melody", "notes")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    final = lib.get(song.id)
    for name in ("rhythm", "harmony", "melody", "notes"):
        assert final.stages[name].progress == pytest.approx(0.25)


def test_reopen_loads_from_disk_and_skips_broken_folders(tmp_path: Path) -> None:
    data = tmp_path / "data"
    lib = Library(data)
    lib.open()
    song = _create(lib, tmp_path)
    (data / "songs" / "broken-abc123").mkdir()
    (data / "songs" / "broken-abc123" / "song.json").write_text("{not json")
    (data / "songs" / "no-record-abc123").mkdir()
    # leftovers of an interrupted run are cleaned on open
    folder = lib.song_dir(song.id)
    (folder / ".song.json.tmp-1-abcd").write_text("partial")
    (folder / ".work" / "rhythm-beats-x").mkdir(parents=True)
    lib2 = Library(data)
    lib2.open()
    assert [s.id for s in lib2.list()] == [song.id]
    assert not (folder / ".song.json.tmp-1-abcd").exists()
    assert not (folder / ".work").exists()


def test_folder_added_while_running_is_picked_up(tmp_path: Path) -> None:
    lib = Library(tmp_path / "data")
    lib.open()
    other = Library(tmp_path / "data")
    other.open()
    song = _create(other, tmp_path)
    assert lib.get(song.id).id == song.id
    assert [s.id for s in lib.list()] == [song.id]


def test_delete(tmp_path: Path) -> None:
    lib = Library(tmp_path / "data")
    lib.open()
    song = _create(lib, tmp_path)
    folder = lib.song_dir(song.id)
    (folder / "stems" / "vocals.wav").write_bytes(b"x" * 1000)
    lib.delete(song.id)
    assert not folder.exists()  # renamed away immediately
    with pytest.raises(SongNotFound):
        lib.get(song.id)
    assert lib.list() == []
    with pytest.raises(SongNotFound):
        lib.delete(song.id)
    with pytest.raises(SongNotFound):
        lib.update(song.id, lambda s: None)


def test_invalid_ids_are_not_found(tmp_path: Path) -> None:
    lib = Library(tmp_path / "data")
    lib.open()
    for bad in ("../../etc", "a/b", ".incoming", ""):
        with pytest.raises(SongNotFound):
            lib.get(bad)
        with pytest.raises(SongNotFound):
            lib.paths(bad)


def test_atomic_write_and_rmtree_on_exfat(tmp_path: Path) -> None:
    target = tmp_path / "x.json"
    atomic_write_json(target, {"a": 1})
    atomic_write_json(target, {"a": 2})
    assert json.loads(target.read_text()) == {"a": 2}
    assert [p.name for p in tmp_path.iterdir() if not p.name.startswith("._")] == ["x.json"]
    with pytest.raises(ValueError):
        atomic_write_json(target, {"a": float("nan")})
    assert json.loads(target.read_text()) == {"a": 2}  # untouched after a failed write
    with pytest.raises(ValueError):
        loads_strict('{"a": NaN}')
    tree = tmp_path / "tree" / "deep"
    tree.mkdir(parents=True)
    for i in range(5):
        (tree / f"{i}.png").write_bytes(b"x")
    rmtree(tmp_path / "tree")  # plain shutil.rmtree trips over vanished ._ companions here
    assert not (tmp_path / "tree").exists()


def test_open_removes_temp_leftovers_in_subfolders(tmp_path: Path) -> None:
    """A crash mid-write leaves hidden temp files/folders (a half-rendered spectrogram can be
    tens of MB); they are removed when the library opens, and nothing else is touched."""
    data = tmp_path / "data"
    lib = Library(data)
    lib.open()
    song = _create(lib, tmp_path)
    folder = lib.song_dir(song.id)
    leftovers = [
        folder / "spectrogram" / ".mix.render-123-abcdef12",
        folder / "spectrogram" / ".vocals.old-9-0011aabb",
        folder / "peaks" / ".mix.json.tmp-77-deadbeef",
        folder / "stems" / ".separation.json.tmp-5-12345678",
        folder / ".score.json.tmp-5-12345678",
    ]
    leftovers[0].mkdir()
    (leftovers[0] / "0.png").write_bytes(b"png")
    leftovers[1].mkdir()
    for p in leftovers[2:]:
        p.write_text("partial")
    keep = [folder / "spectrogram" / "mix", folder / "peaks" / "mix.json", folder / "peaks" / "._mix.json",
            folder / "analysis" / "beats.json"]
    keep[0].mkdir()
    for p in keep[1:]:
        p.write_text("{}")
    Library(data).open()
    assert not [p for p in leftovers if p.exists()]
    assert all(p.exists() for p in keep)


def test_broken_song_json_is_reported_once(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    data = tmp_path / "data"
    lib = Library(data)
    lib.open()
    good = _create(lib, tmp_path)
    broken = data / "songs" / "broken-abc123"
    broken.mkdir()
    (broken / "song.json").write_text("{not json")
    caplog.set_level("WARNING", logger="overtone.library")
    for _ in range(3):  # every GET /songs and SSE connect lists the library
        assert [s.id for s in lib.list()] == [good.id]
    assert sum("broken-abc123" in r.getMessage() for r in caplog.records) == 1
    # fixed on disk: picked up on the next listing
    doc = json.loads((lib.song_dir(good.id) / "song.json").read_text())
    doc["id"] = "broken-abc123"
    (broken / "song.json").write_text(json.dumps(doc))
    assert {s.id for s in lib.list()} == {good.id, "broken-abc123"}
