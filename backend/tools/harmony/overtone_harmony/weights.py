"""Model weights: where they come from, where they live, and how they are verified.

Both chord models publish their weights inside their GitHub repositories, so ``setup``
downloads them from raw.githubusercontent.com at pinned commits and checks size and
SHA-256 before atomically moving each file into ``<models>/harmony/<model>/``.
After setup the tool runs fully offline.
"""

from __future__ import annotations

import hashlib
import os
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote

BTC_COMMIT = "2682317be668032e6e4b269ded36adaa2ad57df0"
ISMIR2019_COMMIT = "481f4ce703f8822b99f4037e9104ba1760e21ea3"
_BTC_RAW = f"https://raw.githubusercontent.com/jayg996/BTC-ISMIR19/{BTC_COMMIT}/"
_ISMIR_RAW = f"https://raw.githubusercontent.com/music-x-lab/ISMIR2019-Large-Vocabulary-Chord-Recognition/{ISMIR2019_COMMIT}/"

MODEL_NAMES: tuple[str, ...] = ("ismir2019", "btc")


@dataclass(frozen=True)
class WeightFile:
    model: str  # "ismir2019" | "btc"
    name: str  # local file name inside <models>/harmony/<model>/
    url: str
    sha256: str
    size: int


def _ismir(split: int, sha256: str, size: int) -> WeightFile:
    upstream = f"cache_data/joint_chord_net_ismir_naive_v1.0_reweight(0.0,10.0)_s{split}.best.sdict"
    return WeightFile("ismir2019", f"joint_chord_net_s{split}.sdict", _ISMIR_RAW + quote(upstream), sha256, size)


WEIGHTS: tuple[WeightFile, ...] = (
    # ISMIR-2019 large-vocabulary chord net: five models (cross-validation splits), averaged.
    _ismir(0, "921b42d5d1cf9ce1c0c0e45a74d409b8066e0acec46058ef74e24ee0fb540761", 5746183),
    _ismir(1, "bcb75859e0efa256696cf5da396b320093317b9b1d9560c304f46c25fe1f8b17", 5746175),
    _ismir(2, "acddf85c3fff29954c4877021177d72e2cba9f729ce80c1010f054c477bf3f61", 5746179),
    _ismir(3, "65d81a3ab73435aaaade586981b4cabdf57b8953d76052703e6968c32ef8421c", 5746175),
    _ismir(4, "5ff6b0ec85640e17a09a9b3de68c93fdd45adc24488e8fa9be5715c28d561122", 5746227),
    # BTC large-vocabulary (170 classes).
    WeightFile("btc", "btc_model_large_voca.pt", _BTC_RAW + "test/btc_model_large_voca.pt",
               "1673d23f8f9a55ae7f9e8b80a51da616debb22675b8d8b67ea6ce0ef37b0ab51", 12229576),
)


class WeightsMissing(RuntimeError):
    """Raised when a model's weights are absent or corrupt; the message says how to fix it."""


def default_models_dir() -> Path:
    env = os.environ.get("OVERTONE_MODELS_DIR")
    if env:
        return Path(env)
    # backend/tools/harmony/overtone_harmony/weights.py -> <project root>/models
    return Path(__file__).resolve().parents[4] / "models"


def model_dir(models_dir: Path, model: str) -> Path:
    return models_dir / "harmony" / model


def weight_files(model: str) -> list[WeightFile]:
    files = [w for w in WEIGHTS if w.model == model]
    if not files:
        raise ValueError(f"unknown chord model {model!r} (choose from {', '.join(MODEL_NAMES)})")
    return files


def weight_path(models_dir: Path, wf: WeightFile) -> Path:
    return model_dir(models_dir, wf.model) / wf.name


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def is_valid(path: Path, wf: WeightFile, *, check_hash: bool = True) -> bool:
    try:
        if path.stat().st_size != wf.size:
            return False
    except OSError:
        return False
    return not check_hash or sha256_of(path) == wf.sha256


def require(models_dir: Path, model: str) -> list[Path]:
    """Paths of a model's weight files; raises :class:`WeightsMissing` if any is absent.

    Only sizes are checked here (hashes are verified once, at download time) so that every
    inference run does not re-hash the files.
    """
    paths = []
    for wf in weight_files(model):
        path = weight_path(models_dir, wf)
        if not is_valid(path, wf, check_hash=False):
            raise WeightsMissing(
                f"{model} chord model weights are missing or incomplete ({path}). "
                "Run: uv run --project backend/tools/harmony python -m overtone_harmony setup --out <dir>"
            )
        paths.append(path)
    return paths


def download(wf: WeightFile, dest: Path, on_bytes: Callable[[int], None] | None = None,
             retries: int = 3, timeout_s: float = 60.0) -> None:
    """Download one weight file to ``dest`` (atomic), verifying size and SHA-256."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    last_error: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            h = hashlib.sha256()
            got = 0
            request = urllib.request.Request(wf.url, headers={"User-Agent": "overtone-harmony-setup"})
            with urllib.request.urlopen(request, timeout=timeout_s) as resp, open(part, "wb") as fh:
                while True:
                    block = resp.read(1 << 16)
                    if not block:
                        break
                    fh.write(block)
                    h.update(block)
                    got += len(block)
                    if on_bytes is not None:
                        on_bytes(len(block))
            if got != wf.size:
                raise OSError(f"size mismatch for {wf.name}: got {got} bytes, expected {wf.size}")
            if h.hexdigest() != wf.sha256:
                raise OSError(f"SHA-256 mismatch for {wf.name}: got {h.hexdigest()}")
            os.replace(part, dest)
            return
        except (urllib.error.URLError, OSError, TimeoutError) as exc:
            last_error = exc
            part.unlink(missing_ok=True)
            if attempt < retries:
                time.sleep(1.5 * attempt)
    raise OSError(f"could not download {wf.url}: {last_error}")
