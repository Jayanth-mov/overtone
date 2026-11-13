"""Model resolution and verification (with a fake Hugging Face cache, no network)."""

from __future__ import annotations

import hashlib
import json

import pytest

from overtone_vocals import models


@pytest.fixture
def fake_repo(out_dir, monkeypatch):
    weights = b"fake whisper weights" * 100
    sha = hashlib.sha256(weights).hexdigest()
    monkeypatch.setattr(models, "WHISPER_FILES", {"config.json": None, "weights.safetensors": (sha, len(weights))})
    snap = models._repo_dir(out_dir) / "snapshots" / models.WHISPER_REVISION
    snap.mkdir(parents=True)
    (snap / "config.json").write_text("{}")
    (snap / "weights.safetensors").write_bytes(weights)
    return out_dir, snap


def test_local_snapshot_is_found_offline(fake_repo):
    root, snap = fake_repo
    assert models.whisper_local(root) == snap
    assert models.ensure_whisper(root, lambda p, m: None, allow_download=False) == snap


def test_incomplete_snapshot_is_not_used(fake_repo):
    root, snap = fake_repo
    (snap / "weights.safetensors").write_bytes(b"truncated")
    assert models.whisper_local(root) is None
    with pytest.raises(models.ModelError, match="setup"):
        models.ensure_whisper(root, lambda p, m: None, allow_download=False)


def test_verify_writes_marker_once_and_detects_corruption(fake_repo):
    root, snap = fake_repo
    seen = []
    models.verify_whisper(root, snap, lambda p, m: seen.append(p))
    assert seen and seen[-1] == pytest.approx(1.0)
    marker = json.loads((root / "vocals" / "verified.json").read_text())
    assert marker["revision"] == models.WHISPER_REVISION
    # second call: size and mtime unchanged -> no hashing
    seen.clear()
    models.verify_whisper(root, snap, lambda p, m: seen.append(p))
    assert seen == []
    # same size, different content -> caught after the marker is invalidated by the new mtime
    path = snap / "weights.safetensors"
    data = bytearray(path.read_bytes())
    data[0] ^= 0xFF
    path.write_bytes(bytes(data))
    import os

    st = path.stat()
    os.utime(path, (st.st_atime, st.st_mtime + 10))
    with pytest.raises(models.ModelError, match="corrupt"):
        models.verify_whisper(root, snap, lambda p, m: None)


def test_models_root_precedence(monkeypatch, tmp_path_factory):
    monkeypatch.setenv("OVERTONE_MODELS_DIR", "/somewhere/models")
    assert str(models.models_root(None)) == "/somewhere/models"
    assert str(models.models_root("/explicit")) == "/explicit"
    monkeypatch.delenv("OVERTONE_MODELS_DIR")
    assert models.models_root(None).name == "models"


def test_swift_f0_self_check():
    check = models.check_swift_f0()
    assert check.hz == pytest.approx(220.0, rel=0.01)
    assert check.confidence >= 0.5
