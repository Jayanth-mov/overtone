"""Model weights: where they come from, how they are verified, where they live.

Both models ship their weights inside their (pinned) PyPI wheels, so ``uv sync`` already
puts them in the tool's environment.  ``setup`` copies them into
``$OVERTONE_MODELS_DIR/notes/`` (the project's single home for model weights, which
``GET /api/system`` reports on) after checking each file's SHA-256 against the value pinned
here.  At run time the copy in the models folder is preferred; the in-package original is
the fallback, so the tool also works before ``setup`` has run.  Nothing is downloaded at run
time, so transcription works offline.
"""

from __future__ import annotations

import hashlib
import importlib.util
import os
import shutil
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

SUBDIR = "notes"


class WeightsError(Exception):
    """A model file is missing or does not match its pinned checksum."""


@dataclass(frozen=True)
class WeightFile:
    label: str
    package: str  # importable top-level package that ships the file
    package_path: str  # path inside that package
    dest: str  # path under <models-dir>/notes/
    size: int
    sha256: str


TRANSKUN_WEIGHTS = WeightFile(
    label="Transkun v2 weights",
    package="transkun",
    package_path="pretrained/2.0.pt",
    dest="transkun-2.0/2.0.pt",
    size=56_408_978,
    sha256="50a80010effc2a59ffcd068a95cd2b29bd7f23a27a3515bc3ccd209c89a3d44c",
)
TRANSKUN_CONF = WeightFile(
    label="Transkun v2 config",
    package="transkun",
    package_path="pretrained/2.0.conf",
    dest="transkun-2.0/2.0.conf",
    size=782,
    sha256="d3d989214eb148230ee5df476d994dcde6af595904d3f968f1221d2e3bea5ac6",
)
BASIC_PITCH_ONNX = WeightFile(
    label="Basic Pitch ICASSP-2022 model (ONNX)",
    package="basic_pitch",
    package_path="saved_models/icassp_2022/nmp.onnx",
    dest="basic-pitch-icassp2022/nmp.onnx",
    size=230_444,
    sha256="2c3c1d144bfa61ad236e92e169c13535c880469a12a047d4e73451f2c059a0ec",
)
ALL_WEIGHTS: tuple[WeightFile, ...] = (TRANSKUN_WEIGHTS, TRANSKUN_CONF, BASIC_PITCH_ONNX)


def default_models_dir() -> Path | None:
    value = os.environ.get("OVERTONE_MODELS_DIR", "").strip()
    return Path(value) if value else None


def sha256_of(path: Path, chunk: int = 4 << 20) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        while block := fh.read(chunk):
            digest.update(block)
    return digest.hexdigest()


def package_file(wf: WeightFile) -> Path:
    """The file inside the installed package (found without importing the package)."""
    spec = importlib.util.find_spec(wf.package)
    if spec is None or not spec.submodule_search_locations:
        raise WeightsError(f"{wf.label}: the '{wf.package}' package is not installed (run uv sync)")
    return Path(next(iter(spec.submodule_search_locations))) / wf.package_path


def models_copy(wf: WeightFile, models_dir: Path) -> Path:
    return models_dir / SUBDIR / wf.dest


def is_valid(path: Path, wf: WeightFile, *, check_hash: bool = True) -> bool:
    try:
        if not path.is_file() or path.stat().st_size != wf.size:
            return False
        return not check_hash or sha256_of(path) == wf.sha256
    except OSError:
        return False


def resolve(wf: WeightFile, models_dir: Path | None) -> Path:
    """A verified copy of ``wf``: the models-folder copy if valid, else the in-package original."""
    if models_dir is not None:
        candidate = models_copy(wf, models_dir)
        if is_valid(candidate, wf):
            return candidate
    original = package_file(wf)
    if not original.is_file():
        raise WeightsError(f"{wf.label} not found at {original} (reinstall: uv sync --reinstall-package {wf.package})")
    if not is_valid(original, wf):
        raise WeightsError(f"{wf.label} at {original} does not match its pinned SHA-256 (corrupt install?)")
    return original


def install(wf: WeightFile, models_dir: Path) -> tuple[Path, bool]:
    """Copy ``wf`` into the models folder unless a valid copy is already there.

    Returns (path, copied).  The copy is written next to the destination and renamed into
    place, so an interrupted setup never leaves a truncated file behind.
    """
    dest = models_copy(wf, models_dir)
    if is_valid(dest, wf):
        return dest, False
    source = package_file(wf)
    if not is_valid(source, wf):
        raise WeightsError(f"{wf.label} in the installed '{wf.package}' package is missing or does not match "
                           f"its pinned SHA-256 ({source})")
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f".{dest.name}.partial")
    try:
        shutil.copyfile(source, tmp)
        if not is_valid(tmp, wf):
            raise WeightsError(f"copying {wf.label} to {dest} produced a corrupt file")
        os.replace(tmp, dest)
    finally:
        if tmp.exists():
            tmp.unlink()
    return dest, True


def install_all(models_dir: Path, on_file: Callable[[int, int, WeightFile, bool], None] | None = None) -> list[Path]:
    paths = []
    for i, wf in enumerate(ALL_WEIGHTS):
        path, copied = install(wf, models_dir)
        paths.append(path)
        if on_file is not None:
            on_file(i + 1, len(ALL_WEIGHTS), wf, copied)
    return paths
