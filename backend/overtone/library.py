"""Song library: one folder per song under ``$OVERTONE_DATA_DIR/songs/<id>/`` (spec §3.1, §4.1).

Folder layout::

    songs/<id>/
      song.json            Song record (schema.Song), always schema-valid, written atomically
      original.<ext>       the uploaded file, untouched
      audio.wav            44.1 kHz stereo PCM16: the canonical timeline
      stems/<stem>.wav     separated stems + separation.json
      analysis/*.json      raw tool outputs (beats, sections, chords, key, melody, lyrics, notes.<part>)
      peaks/<name>.json    waveform peaks for "mix" and each stem
      spectrogram/<name>/  meta.json + <i>.png tiles
      score.json           the smart lead sheet
      logs/<stage>.log     stderr of each stage's tools
      .work/               staging area for tool runs (hidden, cleaned up)

The in-memory cache is the authority while the server runs; every change goes through
:meth:`Library.update`, which re-validates the record against the schema and writes it
atomically (or marks it dirty for a later :meth:`Library.flush` when ``persist=False``, used
for high-frequency progress updates).
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import secrets
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from .schema import CANONICAL_STEMS, Song, SongOptions
from .util import (
    atomic_write_json,
    is_valid_song_id,
    loads_strict,
    new_song_id,
    rmtree,
    utcnow_iso,
    visible_entries,
)

log = logging.getLogger("overtone.library")

SUBDIRS = ("stems", "analysis", "peaks", "spectrogram", "logs")
# Hidden temp names made by util.temp_sibling: ".<name>.<tag>-<pid>-<8 hex>"
LEFTOVER_RE = re.compile(r"\.(?:tmp|render|old|conv)-\d+-[0-9a-f]+$")


class SongNotFound(LookupError):
    def __init__(self, song_id: str) -> None:
        super().__init__(f"Song '{song_id}' not found")
        self.song_id = song_id


@dataclass(frozen=True)
class SongPaths:
    """Every file location inside one song folder."""

    root: Path

    @property
    def song_json(self) -> Path:
        return self.root / "song.json"

    @property
    def audio(self) -> Path:
        return self.root / "audio.wav"

    @property
    def score(self) -> Path:
        return self.root / "score.json"

    @property
    def stems_dir(self) -> Path:
        return self.root / "stems"

    @property
    def analysis_dir(self) -> Path:
        return self.root / "analysis"

    @property
    def peaks_dir(self) -> Path:
        return self.root / "peaks"

    @property
    def spectrogram_root(self) -> Path:
        return self.root / "spectrogram"

    @property
    def logs_dir(self) -> Path:
        return self.root / "logs"

    @property
    def work_dir(self) -> Path:
        return self.root / ".work"

    @property
    def separation(self) -> Path:
        return self.stems_dir / "separation.json"

    def stem(self, name: str) -> Path:
        return self.stems_dir / f"{name}.wav"

    def peaks(self, name: str) -> Path:
        return self.peaks_dir / f"{name}.json"

    def spectrogram(self, name: str) -> Path:
        return self.spectrogram_root / name

    def analysis(self, name: str) -> Path:
        return self.analysis_dir / f"{name}.json"

    def log(self, stage: str) -> Path:
        return self.logs_dir / f"{stage}.log"

    def original(self) -> Path | None:
        for entry in visible_entries(self.root):
            if entry.name.startswith("original.") and entry.is_file():
                return Path(entry.path)
        return None

    def available_stems(self) -> list[str]:
        """Stem names whose WAV exists, in canonical order."""
        return [s for s in CANONICAL_STEMS if self.stem(s).is_file()]

    def ensure_dirs(self) -> None:
        """Create the standard sub-folders (never the song folder itself: a deleted song stays deleted)."""
        for sub in SUBDIRS:
            (self.root / sub).mkdir(exist_ok=True)


class Library:
    """Thread-safe song store backed by ``songs/<id>/song.json`` files."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.songs_dir = data_dir / "songs"
        self.incoming_dir = self.songs_dir / ".incoming"
        self._lock = threading.RLock()
        self._songs: dict[str, Song] = {}
        self._dirty: set[str] = set()
        self._deleted: set[str] = set()
        self._broken: dict[str, str] = {}  # song id -> digest of an invalid song.json already reported

    # ------------------------------------------------------------------ setup

    def open(self) -> None:
        """Create the folders, clear leftovers of interrupted operations and load every song."""
        self.songs_dir.mkdir(parents=True, exist_ok=True)
        self.incoming_dir.mkdir(exist_ok=True)
        self._cleanup_leftovers()
        with self._lock:
            self._songs.clear()
            for entry in visible_entries(self.songs_dir):
                if entry.is_dir():
                    self._load_folder(entry.name)

    def _cleanup_leftovers(self) -> None:
        for entry in os.scandir(self.songs_dir):
            if entry.name.startswith(".trash-"):
                rmtree(Path(entry.path))
        for entry in visible_entries(self.incoming_dir):
            rmtree(Path(entry.path))

    def _load_folder(self, song_id: str) -> Song | None:
        if not is_valid_song_id(song_id):
            return None
        path = self.songs_dir / song_id / "song.json"
        try:
            raw = path.read_bytes()
        except OSError:
            return None
        # Keyed on the content, not the mtime: exFAT timestamps are too coarse to see a quick fix.
        stamp = hashlib.sha1(raw).hexdigest()
        if self._broken.get(song_id) == stamp:
            return None  # already reported; tried again once song.json changes
        try:
            song = Song.model_validate(loads_strict(raw))
        except Exception as exc:  # corrupt or from an incompatible version: leave it alone, say so
            log.warning("Ignoring song folder %s: invalid song.json (%s)", song_id, exc)
            self._broken[song_id] = stamp
            return None
        self._broken.pop(song_id, None)
        if song.id != song_id:
            log.warning("Song folder %s holds id %r; using the folder name", song_id, song.id)
            song = song.model_copy(update={"id": song_id})
        self._remove_leftovers(self.paths(song_id))
        self._songs[song_id] = song
        return song

    @staticmethod
    def _remove_leftovers(paths: SongPaths) -> None:
        """Delete what an interrupted run left behind: the tool staging area and the hidden temp
        files/folders of atomic writes (``.<name>.tmp-*``, spectrogram ``.<name>.render-*``,
        ``.<name>.old-*``, stem ``.<name>.conv-*``) in the song folder and its sub-folders.
        Only called when a folder is loaded, i.e. before any job can be using it."""
        rmtree(paths.work_dir)
        for folder in (paths.root, *(paths.root / sub for sub in SUBDIRS)):
            try:
                entries = list(os.scandir(folder))
            except OSError:
                continue
            for entry in entries:
                if entry.name.startswith(".") and not entry.name.startswith("._") and LEFTOVER_RE.search(entry.name):
                    rmtree(Path(entry.path))

    # ------------------------------------------------------------------ paths

    def song_dir(self, song_id: str) -> Path:
        if not is_valid_song_id(song_id):
            raise SongNotFound(song_id)
        return self.songs_dir / song_id

    def paths(self, song_id: str) -> SongPaths:
        return SongPaths(self.song_dir(song_id))

    # ------------------------------------------------------------------ reads

    def exists(self, song_id: str) -> bool:
        with self._lock:
            return song_id in self._songs

    def get(self, song_id: str) -> Song:
        with self._lock:
            song = self._songs.get(song_id)
            if song is None:
                # a folder may have been copied in while we run
                if song_id not in self._deleted and is_valid_song_id(song_id):
                    song = self._load_folder(song_id)
                if song is None:
                    raise SongNotFound(song_id)
            return song.model_copy(deep=True)

    def list(self) -> list[Song]:
        """All songs, newest first.  Picks up folders added on disk and drops vanished ones."""
        with self._lock:
            on_disk = {e.name for e in visible_entries(self.songs_dir) if e.is_dir()}
            for song_id in on_disk - self._songs.keys() - self._deleted:
                self._load_folder(song_id)
            for song_id in list(self._songs):
                if song_id not in on_disk:
                    del self._songs[song_id]
            songs = [s.model_copy(deep=True) for s in self._songs.values()]
        songs.sort(key=lambda s: (s.created_at, s.id), reverse=True)
        return songs

    def ids(self) -> list[str]:
        with self._lock:
            return list(self._songs)

    # ------------------------------------------------------------------ writes

    def create(
        self,
        *,
        upload: Path,
        filename: str,
        title: str,
        artist: str | None,
        duration_s: float,
        channels: int,
        size_bytes: int,
        options: SongOptions,
    ) -> Song:
        """Create the song folder, move the upload in as ``original.<ext>`` and write song.json."""
        ext = Path(filename).suffix.lower() or upload.suffix.lower() or ".bin"
        with self._lock:
            for _ in range(20):
                song_id = new_song_id(title)
                folder = self.songs_dir / song_id
                if song_id not in self._songs and not folder.exists():
                    break
            else:  # pragma: no cover - 16 million ids per slug
                raise RuntimeError("could not allocate a unique song id")
            folder.mkdir()
            try:
                paths = SongPaths(folder)
                paths.ensure_dirs()
                os.replace(upload, folder / f"original{ext}")
                song = Song(
                    id=song_id,
                    title=title,
                    artist=artist,
                    filename=filename,
                    created_at=utcnow_iso(),
                    duration_s=round(max(0.0, duration_s), 6),
                    sample_rate=44100,
                    channels=max(1, channels),
                    size_bytes=size_bytes,
                    status="queued",
                    options=options,
                )
                atomic_write_json(paths.song_json, song)
            except BaseException:
                rmtree(folder)
                raise
            self._songs[song_id] = song
            self._deleted.discard(song_id)
            return song.model_copy(deep=True)

    def update(
        self,
        song_id: str,
        fn: Callable[[Song], None] | None = None,
        *,
        persist: bool = True,
        notify: Callable[[Song], None] | None = None,
    ) -> Song:
        """Apply ``fn`` to a copy of the record, re-validate it, store it and (optionally) write it.

        ``fn`` mutates the copy in place.  Validation catches invalid values (pydantic does not
        validate attribute assignment), so song.json can never become schema-invalid.
        ``notify`` runs under the library lock right after the change, so events published from
        it reach listeners in the same order as the updates themselves.  It must not block.
        """
        with self._lock:
            current = self._songs.get(song_id)
            if current is None:
                raise SongNotFound(song_id)
            draft = current.model_copy(deep=True)
            if fn is not None:
                fn(draft)
            song = Song.model_validate(draft.model_dump())
            self._songs[song_id] = song
            if persist:
                self._write(song)
            else:
                self._dirty.add(song_id)
            result = song.model_copy(deep=True)
            if notify is not None:
                notify(result)
            return result

    def flush(self, song_id: str | None = None) -> None:
        """Write records that were updated with ``persist=False``."""
        with self._lock:
            targets = [song_id] if song_id is not None else list(self._dirty)
            for sid in targets:
                if sid in self._dirty and sid in self._songs:
                    self._write(self._songs[sid])

    def _write(self, song: Song) -> None:
        folder = self.songs_dir / song.id
        if not folder.is_dir():
            raise SongNotFound(song.id)
        atomic_write_json(folder / "song.json", song)
        self._dirty.discard(song.id)

    def delete(self, song_id: str) -> None:
        """Remove a song: rename its folder out of sight (instant), then delete it in the background."""
        with self._lock:
            folder = self.song_dir(song_id)
            if song_id not in self._songs and not folder.exists():
                raise SongNotFound(song_id)
            self._songs.pop(song_id, None)
            self._dirty.discard(song_id)
            self._deleted.add(song_id)
            if not folder.exists():
                return
            trash = self.songs_dir / f".trash-{song_id}-{secrets.token_hex(3)}"
            try:
                os.replace(folder, trash)
            except OSError:
                trash = folder
        threading.Thread(target=rmtree, args=(trash,), name=f"delete-{song_id}", daemon=True).start()

    def new_incoming_path(self, suffix: str) -> Path:
        """A fresh path for an upload being received (same volume as the song folders)."""
        self.incoming_dir.mkdir(parents=True, exist_ok=True)
        return self.incoming_dir / f"upload-{secrets.token_hex(8)}{suffix}"
