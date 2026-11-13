"""Streaming overlap-add: exact reconstruction, ordering and padding (no model needed)."""

from __future__ import annotations

import numpy as np
import pytest

from overtone_separate.engine import (
    ChunkPlan,
    fade_window,
    reflect_index,
    run_overlap_add,
    triangle_window,
    virtual_slice,
)


def _identity_run(x: np.ndarray, plan: ChunkPlan, window, sources: int = 3):
    """A fake model whose every source is the input chunk (scaled by its index + 1)."""
    calls: list[tuple[int, int]] = []

    def chunk_fn(start: int, seg: int) -> np.ndarray:
        calls.append((start, seg))
        part = virtual_slice(x, start, start + seg, plan.pad_left)
        return np.stack([part * (i + 1) for i in range(sources)]).astype(np.float32)

    blocks: list[np.ndarray] = []
    progress: list[tuple[int, int]] = []
    delivered = run_overlap_add(plan, sources, x.shape[0], chunk_fn, window, blocks.append,
                                lambda d, t: progress.append((d, t)))
    return np.concatenate(blocks, axis=-1), calls, blocks, progress, delivered


@pytest.mark.parametrize("length", [1, 7, 999, 1000, 1001, 2500, 2501, 10_000, 12_345])
@pytest.mark.parametrize("overlap", [1, 2, 4])
def test_roformer_style_plan_reconstructs_input_exactly(length: int, overlap: int) -> None:
    rng = np.random.default_rng(length + overlap)
    x = rng.standard_normal((2, length)).astype(np.float32)
    chunk = 1000
    step = chunk // overlap
    border = chunk - step
    pad = border if (length > 2 * border and border > 0) else 0
    plan = ChunkPlan(length=length, chunk=chunk, step=step, pad_left=pad, pad_right=pad)
    fade = min(chunk // 10, chunk - step)  # as RoformerBackend does
    y, calls, blocks, progress, delivered = _identity_run(x, plan, fade_window(chunk, fade))
    assert delivered == length
    assert y.shape == (3, 2, length)
    for i in range(3):
        np.testing.assert_allclose(y[i], x * (i + 1), rtol=1e-5, atol=1e-5)
    assert [c[0] for c in calls] == list(plan.starts)
    assert progress[-1] == (plan.num_chunks, plan.num_chunks)
    assert all(b.flags["C_CONTIGUOUS"] and b.dtype == np.float32 for b in blocks)


@pytest.mark.parametrize("length", [5, 343_979, 343_980, 343_981, 1_000_000])
def test_demucs_style_plan_reconstructs_input_exactly(length: int) -> None:
    x = np.sin(np.arange(length, dtype=np.float64) / 37.0)[None].repeat(2, 0).astype(np.float32)
    x[1] *= -0.5
    seg = 343_980
    plan = ChunkPlan(length=length, chunk=seg, step=int(0.75 * seg))
    y, *_ = _identity_run(x, plan, triangle_window(seg), sources=2)
    np.testing.assert_allclose(y[0], x, rtol=1e-5, atol=1e-6)
    np.testing.assert_allclose(y[1], 2 * x, rtol=1e-5, atol=1e-6)


def test_output_is_weighted_average_of_overlapping_chunks() -> None:
    """Each chunk predicts a constant (its index); outputs must blend them by the window."""
    length, chunk, step = 3000, 1000, 500
    plan = ChunkPlan(length=length, chunk=chunk, step=step)
    window = triangle_window(chunk)
    predictions = {}

    def chunk_fn(start: int, seg: int) -> np.ndarray:
        k = start // step
        predictions[k] = (start, seg)
        return np.full((1, 1, seg), float(k), dtype=np.float32)

    out: list[np.ndarray] = []
    run_overlap_add(plan, 1, 1, chunk_fn, window, out.append)
    y = np.concatenate(out, axis=-1)[0, 0]
    # Reference: dense accumulation over the whole signal.
    acc = np.zeros(length)
    wsum = np.zeros(length)
    for k, (start, seg) in predictions.items():
        w = window(seg, k == 0, k == len(predictions) - 1)
        acc[start:start + seg] += k * w
        wsum[start:start + seg] += w
    np.testing.assert_allclose(y, acc / wsum, rtol=1e-5)


def test_blocks_are_delivered_in_order_before_the_end() -> None:
    """Streaming: finished audio leaves the runner while later chunks are still pending."""
    length, chunk, step = 50_000, 4000, 2000
    plan = ChunkPlan(length=length, chunk=chunk, step=step, pad_left=2000, pad_right=2000)
    x = np.arange(length, dtype=np.float32)[None]
    seen_before_last_chunk = []
    delivered = [0]

    def chunk_fn(start: int, seg: int) -> np.ndarray:
        seen_before_last_chunk.append(delivered[0])
        return virtual_slice(x, start, start + seg, plan.pad_left)[None]

    def sink(block: np.ndarray) -> None:
        delivered[0] += block.shape[-1]

    run_overlap_add(plan, 1, 1, chunk_fn, fade_window(chunk, chunk // 10), sink)
    assert delivered[0] == length
    assert seen_before_last_chunk[-1] > length - 3 * chunk  # most audio was already out


def test_model_shape_mismatch_raises() -> None:
    plan = ChunkPlan(length=100, chunk=50, step=25)
    with pytest.raises(RuntimeError, match="expected"):
        run_overlap_add(plan, 2, 2, lambda s, n: np.zeros((2, 2, n + 1), np.float32), triangle_window(50),
                        lambda b: None)


def test_reflect_index_matches_numpy_reflect_padding() -> None:
    x = np.arange(10)
    padded = np.pad(x, (7, 7), mode="reflect")
    idx = reflect_index(np.arange(-7, 17), len(x))
    np.testing.assert_array_equal(x[idx], padded)


def test_virtual_slice_inside_is_a_view() -> None:
    x = np.zeros((2, 100), np.float32)
    v = virtual_slice(x, 20, 60, pad_left=10)
    assert v.base is x and v.shape == (2, 40)


def test_fade_window_edges() -> None:
    w = fade_window(100, 10)
    mid = w(100, False, False)
    assert mid[0] == 0.0 and mid[-1] == 0.0 and mid[50] == 1.0
    assert w(100, True, False)[0] == 1.0 and w(100, True, False)[-1] == 0.0
    assert w(100, False, True)[-1] == 1.0 and w(100, False, True)[0] == 0.0
    assert w(60, False, True).shape == (60,)


def test_triangle_window_never_zero() -> None:
    w = triangle_window(11)(11, True, True)
    assert w.min() > 0 and w.max() == 1.0


@pytest.mark.parametrize("bad", [dict(chunk=0, step=1), dict(chunk=10, step=0), dict(chunk=10, step=11)])
def test_invalid_plans_are_rejected(bad: dict) -> None:
    with pytest.raises(ValueError):
        ChunkPlan(length=100, **bad)
    with pytest.raises(ValueError):
        ChunkPlan(length=0, chunk=10, step=5)


def test_mono_stats_match_numpy_without_full_length_temporaries() -> None:
    from overtone_separate.backends import mono_stats

    rng = np.random.default_rng(3)
    x = (rng.standard_normal((2, 1_234_567)) * 0.25 + 0.02).astype(np.float32)
    mean, std = mono_stats(x, block=100_000)
    mono = x.astype(np.float64).mean(axis=0)
    assert mean == pytest.approx(mono.mean(), rel=1e-9, abs=1e-12)
    assert std == pytest.approx(mono.std(), rel=1e-9)


@pytest.mark.parametrize("model_id, sources", [("htdemucs", 4), ("htdemucs_ft", 4), ("htdemucs_6s", 6)])
def test_demucs_models_load_with_exact_segment(model_id: str, sources: int) -> None:
    """Loading only (no inference): bags and single models, segment from the Fraction 39/5 s."""
    torch = pytest.importorskip("torch")
    from conftest import models_dir
    from overtone_separate.backends import DemucsBackend
    from overtone_separate.registry import MODELS

    spec = MODELS[model_id]
    files = [models_dir() / "separation" / spec.id / f.name for f in spec.files]
    if not all(f.is_file() for f in files):
        pytest.skip(f"{model_id} weights not installed")
    backend = DemucsBackend(spec, files, torch.device("cpu"), "fp32")
    backend.load()
    assert backend.segment_samples == 343_980
    assert len(backend.sources) == sources
    plan = backend.plan(44_100 * 60)
    assert plan.step == int(0.75 * 343_980) and plan.num_chunks == 11
    backend.unload()
