"""Model weight files: pinned checksums, installation into the models folder, resolution."""

from __future__ import annotations

from pathlib import Path

from overtone_notes import weights


def test_package_files_match_their_pins():
    for wf in weights.ALL_WEIGHTS:
        path = weights.package_file(wf)
        assert weights.is_valid(path, wf), f"{wf.label} at {path}"


def test_install_is_idempotent_and_repairs_corruption(tmp_path: Path):
    models = tmp_path / "models"
    first = weights.install_all(models)
    assert [p.relative_to(models).as_posix() for p in first] == [f"notes/{wf.dest}" for wf in weights.ALL_WEIGHTS]
    copied = []
    weights.install_all(models, on_file=lambda i, n, wf, did_copy: copied.append(did_copy))
    assert copied == [False, False, False]
    # Corrupt one copy: resolve() falls back to the package, install() repairs it.
    target = weights.models_copy(weights.TRANSKUN_CONF, models)
    target.write_text("{}")
    assert weights.resolve(weights.TRANSKUN_CONF, models) == weights.package_file(weights.TRANSKUN_CONF)
    path, did_copy = weights.install(weights.TRANSKUN_CONF, models)
    assert did_copy and weights.is_valid(path, weights.TRANSKUN_CONF)
    assert weights.resolve(weights.TRANSKUN_CONF, models) == target
    assert not list(target.parent.glob(".*.partial"))


def test_resolve_without_models_dir_uses_the_package():
    assert weights.resolve(weights.BASIC_PITCH_ONNX, None) == weights.package_file(weights.BASIC_PITCH_ONNX)
