"""DemucsBackend's streaming loop against ``demucs.apply.apply_model(split=True, shifts=0)``.

Tiny random HTDemucs models (no weights, CPU, < 1 s): single models and a bag of models,
with a DC offset in the input, over lengths that end mid-chunk, on a chunk boundary and
inside the first chunk.
"""

from __future__ import annotations

import warnings
from fractions import Fraction

import numpy as np
import pytest

torch = pytest.importorskip("torch")
pytest.importorskip("demucs")

from demucs.apply import BagOfModels, apply_model  # noqa: E402
from demucs.htdemucs import HTDemucs  # noqa: E402

from overtone_separate.backends import DemucsBackend, mono_stats  # noqa: E402
from overtone_separate.registry import MODELS  # noqa: E402

SOURCES = list(MODELS["htdemucs"].sources)


def tiny_htdemucs(seed: int) -> HTDemucs:
    torch.manual_seed(seed)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        model = HTDemucs(sources=SOURCES, channels=4, depth=2, nfft=512, t_layers=1, t_heads=2,
                         segment=Fraction(1, 2), dconv_comp=2, norm_starts=10)
    return model.eval()


def _backend(model) -> DemucsBackend:
    backend = DemucsBackend(MODELS["htdemucs"], [], torch.device("cpu"), "fp32")
    backend.model = model
    members = model.models if isinstance(model, BagOfModels) else [model]
    backend.segment_samples = int(min(m.segment for m in members) * 44100)
    return backend


def _reference(model, x: np.ndarray) -> np.ndarray:
    """What demucs.api.Separator computes (standardise, apply_model, undo), with the mean
    shared across the sources as DemucsBackend documents."""
    mean, std = mono_stats(x)
    std += 1e-8
    xs = torch.from_numpy(((x - mean) / std).astype(np.float32))[None]
    with torch.inference_mode():
        out = apply_model(model, xs, shifts=0, split=True, overlap=0.25, device="cpu")[0].numpy()
    return out * std + mean / len(SOURCES)


@pytest.mark.parametrize("length", [5_000, 22_050, 16_537 * 4 + 11, 100_001])
def test_streaming_equals_apply_model(length: int) -> None:
    model = tiny_htdemucs(0)
    rng = np.random.default_rng(length)
    x = (rng.standard_normal((2, length)) * 0.2 + 0.05).astype(np.float32)  # with a DC offset
    backend = _backend(model)
    blocks: list[np.ndarray] = []
    progress: list = []
    backend.separate(x, blocks.append, lambda d, t: progress.append((d, t)))
    ours = np.concatenate(blocks, axis=-1)
    assert ours.shape == (4, 2, length)
    np.testing.assert_allclose(ours, _reference(model, x), rtol=1e-4, atol=1e-6)
    assert progress[-1] == (backend.plan(length).num_chunks,) * 2


def test_bag_of_models_equals_apply_model() -> None:
    """htdemucs_ft-style bag: every model contributes only the sources its weights select."""
    bag = BagOfModels([tiny_htdemucs(1), tiny_htdemucs(2)], weights=[[1.0, 1.0, 0.0, 0.0], [0.0, 1.0, 1.0, 1.0]])
    x = (np.random.default_rng(9).standard_normal((2, 60_000)) * 0.2).astype(np.float32)
    backend = _backend(bag)
    blocks: list[np.ndarray] = []
    backend.separate(x, blocks.append)
    np.testing.assert_allclose(np.concatenate(blocks, axis=-1), _reference(bag, x), rtol=1e-4, atol=1e-6)
