"""The vendored BS-RoFormer and its streaming inference, on a tiny random model (no weights).

* ``RoformerBackend.separate`` (streaming overlap-add, virtual reflect padding) must equal a
  verbatim port of MSST's dense ``demix`` (the inference the published SW scores come from)
  for every length regime: shorter than half a chunk, shorter than a chunk, padded, many chunks.
* The fused mask estimators must equal the 62-MLP original, the rotary embedding must equal
  ``rotary-embedding-torch``, and loading a checkpoint on the meta device must reproduce the
  model it was saved from.
* A chunk whose float16 output is not finite is recomputed in float32; NaN/inf that remain are
  zeroed and counted (never silently).
"""

from __future__ import annotations

import hashlib

import numpy as np
import pytest

torch = pytest.importorskip("torch")
F = torch.nn.functional

from overtone_separate.backends import RoformerBackend  # noqa: E402
from overtone_separate.registry import ModelFile, ModelSpec  # noqa: E402
from overtone_separate.roformer import BSRoformer, RotaryEmbedding  # noqa: E402

TINY = dict(dim=16, depth=2, stereo=True, num_stems=3, time_transformer_depth=1, freq_transformer_depth=1,
            linear_transformer_depth=0, freqs_per_bands=(1, 2, 2, 4, 8, 16), dim_head=8, heads=2,
            dim_freqs_in=33, stft_n_fft=64, stft_hop_length=16, stft_win_length=64, stft_normalized=False,
            mask_estimator_depth=2, mlp_expansion_factor=2, skip_connection=False)
CHUNK = 1024


def tiny_model(seed: int = 0) -> BSRoformer:
    torch.manual_seed(seed)
    return BSRoformer(**TINY).eval()


def tiny_spec(files: tuple = ()) -> ModelSpec:
    return ModelSpec(id="tiny_roformer", title="Tiny RoFormer", arch="bs_roformer", files=files,
                     sources=("bass", "drums", "vocals"), licence="test", homepage="", config=dict(TINY),
                     inference=dict(chunk_size=CHUNK, num_overlap=2))


def msst_demix(model, mix: torch.Tensor, chunk_size: int, num_overlap: int) -> torch.Tensor:
    """ZFTurbo MSST ``utils/model_utils.py::demix``, generic mode, batch size 1 (same maths)."""
    fade_size = chunk_size // 10
    step = chunk_size // num_overlap
    border = chunk_size - step
    length_init = mix.shape[-1]
    windowing_array = torch.ones(chunk_size)
    windowing_array[-fade_size:] = torch.linspace(1, 0, fade_size)
    windowing_array[:fade_size] = torch.linspace(0, 1, fade_size)
    if length_init > 2 * border and border > 0:
        mix = F.pad(mix, (border, border), mode="reflect")
    result = torch.zeros((model.num_stems,) + tuple(mix.shape))
    counter = torch.zeros(mix.shape[-1])
    i = 0
    while i < mix.shape[1]:
        part = mix[:, i:i + chunk_size]
        chunk_len = part.shape[-1]
        if chunk_len > chunk_size // 2:
            part = F.pad(part, (0, chunk_size - chunk_len), mode="reflect")
        else:
            part = F.pad(part, (0, chunk_size - chunk_len), mode="constant", value=0.0)
        start = i
        i += step
        with torch.inference_mode():
            x = model(part[None])
        first = start == 0
        last = start + step >= mix.shape[1]
        window = windowing_array.clone()
        if first:
            window[:fade_size] = 1
        if last:
            window[-fade_size:] = 1
        result[..., start:start + chunk_len] += x[0, ..., :chunk_len] * window[..., :chunk_len]
        counter[start:start + chunk_len] += window[..., :chunk_len]
    est = result / counter
    if length_init > 2 * border and border > 0:
        est = est[..., border:-border]
    return est


def _stream(model, x: np.ndarray, num_overlap: int) -> tuple[np.ndarray, list]:
    backend = RoformerBackend(tiny_spec(), [], torch.device("cpu"), "fp32", num_overlap=num_overlap)
    backend.model = model
    blocks: list[np.ndarray] = []
    progress: list = []
    backend.separate(x, blocks.append, lambda d, t: progress.append((d, t)))
    return np.concatenate(blocks, axis=-1), progress


# Lengths: < chunk/2 (zero-padded chunk), < chunk, == 2 * border (not padded), just above it
# (reflect-padded song), several chunks, and a tail shorter than a step.
@pytest.mark.parametrize("length", [300, 700, 1024, 1025, 3000, 5321])
@pytest.mark.parametrize("num_overlap", [2, 3, 4])
def test_streaming_equals_msst_demix(length: int, num_overlap: int) -> None:
    model = tiny_model()
    rng = np.random.default_rng(length * 7 + num_overlap)
    x = (rng.standard_normal((2, length)) * 0.3).astype(np.float32)
    ours, progress = _stream(model, x, num_overlap)
    ref = msst_demix(model, torch.from_numpy(x), CHUNK, num_overlap).numpy()
    assert ours.shape == ref.shape == (3, 2, length)
    np.testing.assert_allclose(ours, ref, rtol=1e-4, atol=2e-6)
    assert progress[-1][0] == progress[-1][1]


def test_without_overlap_every_sample_comes_from_one_chunk() -> None:
    """--overlap 1: no cross-fade (MSST's 10 % fade would leave zero-weight samples)."""
    model = tiny_model()
    x = (np.random.default_rng(1).standard_normal((2, 2500)) * 0.3).astype(np.float32)
    ours, _ = _stream(model, x, 1)
    assert np.isfinite(ours).all()
    # Chunk 0 covers [0, 1024): equal to the model on that chunk alone.
    with torch.inference_mode():
        y0 = model(torch.from_numpy(x[:, :CHUNK])[None])[0].numpy()
    np.testing.assert_allclose(ours[..., :CHUNK], y0, rtol=1e-4, atol=2e-6)


def test_fused_mask_estimators_equal_the_per_band_mlps() -> None:
    model = tiny_model(3)
    x = torch.randn(1, 2, 4096) * 0.3
    with torch.inference_mode():
        unfused = model(x)
        model.fuse()
        fused = model(x)
    np.testing.assert_allclose(fused.numpy(), unfused.numpy(), rtol=1e-4, atol=1e-6)
    assert model.fused_masks is not None and len(model.fused_masks.runs) == 5  # widths 1,2,4,8,16


def test_rotary_embedding_matches_rotary_embedding_torch() -> None:
    ref_mod = pytest.importorskip("rotary_embedding_torch")
    ref = ref_mod.RotaryEmbedding(dim=64)
    ours = RotaryEmbedding(64)
    np.testing.assert_allclose(ours.freqs.detach().numpy(), ref.freqs.detach().numpy(), rtol=1e-6)
    t = torch.randn(2, 3, 8, 1151, 64)  # (q/k, batch, heads, positions, dim): a 13 s chunk's frames
    expected = ref.rotate_queries_or_keys(t)
    np.testing.assert_allclose(ours.rotate(t).numpy(), expected.numpy(), rtol=1e-4, atol=2e-5)


def test_checkpoint_loads_on_the_meta_device_and_reproduces_the_model(work_dir) -> None:
    """RoformerBackend.load(): strict keys, mmap + assign, fused in float32."""
    model = tiny_model(5)
    path = work_dir / "tiny.ckpt"
    torch.save(model.state_dict(), str(path))
    data = path.read_bytes()
    spec = tiny_spec((ModelFile(path.name, len(data), hashlib.sha256(data).hexdigest(), ()),))
    backend = RoformerBackend(spec, [path], torch.device("cpu"), "fp32")
    backend.load()
    loaded = backend.model
    assert loaded.fused_masks is not None and len(loaded.mask_estimators) == 0
    assert all(t.device.type == "cpu" for t in list(loaded.parameters()) + list(loaded.buffers()))
    x = torch.randn(1, 2, 2048) * 0.3
    with torch.inference_mode():
        np.testing.assert_allclose(loaded(x).numpy(), model(x).numpy(), rtol=1e-4, atol=1e-6)
    backend.unload()
    assert backend.model is None


class _BreaksUnderFloat16(torch.nn.Module):
    """A model whose float16 run overflows (NaN), like a pathological chunk on the GPU."""

    def __init__(self, inner, always: bool = False) -> None:
        super().__init__()
        self.inner = inner
        self.always = always

    def forward(self, x):
        y = self.inner(x)
        if self.always or torch.is_autocast_enabled(x.device.type):
            y = y.clone()
            y[..., 100:110] = float("nan")
        return y


def test_float16_overflow_is_recomputed_in_float32() -> None:
    model = tiny_model(7)
    x = (np.random.default_rng(2).standard_normal((2, 3000)) * 0.3).astype(np.float32)
    backend = RoformerBackend(tiny_spec(), [], torch.device("cpu"), "fp16")
    backend.model = _BreaksUnderFloat16(model)
    blocks: list[np.ndarray] = []
    backend.separate(x, blocks.append)
    expected, _ = _stream(model, x, 2)  # plain float32
    np.testing.assert_allclose(np.concatenate(blocks, axis=-1), expected, rtol=1e-5, atol=1e-7)
    assert backend.fp32_retries == backend.plan(3000).num_chunks and backend.nonfinite == 0


def test_nonfinite_output_is_zeroed_and_counted() -> None:
    backend = RoformerBackend(tiny_spec(), [], torch.device("cpu"), "fp32")
    backend.model = _BreaksUnderFloat16(tiny_model(), always=True)
    blocks: list[np.ndarray] = []
    backend.separate((np.random.default_rng(3).standard_normal((2, 700)) * 0.3).astype(np.float32), blocks.append)
    out = np.concatenate(blocks, axis=-1)
    assert np.isfinite(out).all()
    assert backend.nonfinite == 3 * 2 * 10 * 2  # stems x channels x samples x chunks
    assert backend.fp32_retries == 0
