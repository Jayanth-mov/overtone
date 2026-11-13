"""Band-Split RoFormer (BS-RoFormer), inference only.

Vendored and trimmed from ZFTurbo's Music-Source-Separation-Training
(``models/bs_roformer/bs_roformer.py``), which builds on Phil Wang's (lucidrains) BS-RoFormer
implementation of Lu et al., "Music Source Separation with Band-Split RoPE Transformer"
(arXiv:2309.02612).  Both are MIT licensed:

    Copyright (c) 2023 Phil Wang
    Copyright (c) 2024 Roman Solovyev (ZFTurbo)

    Permission is hereby granted, free of charge, to any person obtaining a copy of this
    software and associated documentation files (the "Software"), to deal in the Software
    without restriction, including without limitation the rights to use, copy, modify, merge,
    publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons
    to whom the Software is furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all copies or
    substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
    INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR
    PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE
    FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
    OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
    DEALINGS IN THE SOFTWARE.

Changes from upstream: training-only code (losses, checkpointing, dropout, PoPE, linear
attention) is removed; module names and nesting are unchanged, so upstream checkpoints load
with ``strict=True``.  Rotary angles, RMS norms, the STFT and the complex masking always run
in float32, so the model can run under float16 autocast on Apple GPUs without losing the
positional precision of 1000+ frame sequences.  The 62 per-band mask-estimator MLPs can be
fused into a few batched matmuls (:meth:`BSRoformer.fuse`), which removes ~1100 tiny kernel
launches per chunk on MPS without changing the maths.
"""

from __future__ import annotations

from collections.abc import Sequence

import torch
import torch.nn.functional as F
from einops import rearrange
from torch import nn


def _autocast_off(device: torch.device):
    """A context that disables autocast on ``device`` (no-op where autocast is unsupported)."""
    try:
        return torch.autocast(device_type=device.type, enabled=False)
    except (RuntimeError, ValueError):  # pragma: no cover - exotic backends
        return torch.autocast(device_type="cpu", enabled=False)


class RMSNorm(nn.Module):
    def __init__(self, dim: int) -> None:
        super().__init__()
        self.scale = dim**0.5
        self.gamma = nn.Parameter(torch.ones(dim))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # F.normalize(x) * scale * gamma, with the norm accumulated in float32 (in float16 the
        # squared norm of a 256-dim feature can overflow).  Normalise first, then scale, so no
        # intermediate exceeds the float16 range.
        inv = torch.linalg.vector_norm(x, dim=-1, keepdim=True, dtype=torch.float32).clamp_min_(1e-12).reciprocal_()
        return (x * inv.to(x.dtype)) * (self.gamma * self.scale).to(x.dtype)


class RotaryEmbedding(nn.Module):
    """Rotary position embedding, numerically equivalent to rotary-embedding-torch's default
    ("lang" frequencies, theta 10000, rotating the full head dimension in interleaved pairs).

    Each pair (x[2i], x[2i+1]) is rotated by angle pos * freqs[i]; that is a complex product
    (x[2i] + j x[2i+1]) * e^(j angle), which is also the fastest formulation on MPS.  Angles
    and the product are computed in float32 (a float16 angle would be off by ~1 rad at
    position 1000).  The parameter keeps upstream's name ``freqs`` so checkpoints load.
    """

    def __init__(self, dim: int, theta: float = 10000.0) -> None:
        super().__init__()
        # Explicit CPU: the model may be built under `torch.device("meta")` (see backends.py).
        freqs = 1.0 / (theta ** (torch.arange(0, dim, 2, device="cpu")[: dim // 2].float() / dim))
        self.freqs = nn.Parameter(freqs, requires_grad=False)
        self._cache: dict[tuple[int, str], torch.Tensor] = {}

    def phasors(self, seq_len: int, device: torch.device) -> torch.Tensor:
        """complex64 (seq_len, dim/2) table of e^(j * pos * freq), cached per length and device."""
        key = (seq_len, str(device))
        hit = self._cache.get(key)
        if hit is None:
            with _autocast_off(device):
                pos = torch.arange(seq_len, device=device, dtype=torch.float32)
                angles = torch.outer(pos, self.freqs.detach().to(device=device, dtype=torch.float32))
                hit = torch.polar(torch.ones_like(angles), angles)
            self._cache[key] = hit
        return hit

    def rotate(self, t: torch.Tensor) -> torch.Tensor:
        """Rotate queries and/or keys shaped (..., seq, dim); returns a tensor of t's dtype."""
        rot = self.phasors(t.shape[-2], t.device)
        c = torch.view_as_complex(t.float().unflatten(-1, (-1, 2)).contiguous())
        return torch.view_as_real(c * rot).flatten(-2).to(t.dtype)

    def _apply(self, fn, recurse=True):  # torch hook: moving or casting invalidates the cache
        self._cache = {}
        return super()._apply(fn, recurse)


class FeedForward(nn.Module):
    def __init__(self, dim: int, mult: int = 4) -> None:
        super().__init__()
        dim_inner = int(dim * mult)
        # Indices match upstream (Dropout layers at 3 and 5 are identities at inference).
        self.net = nn.Sequential(
            RMSNorm(dim), nn.Linear(dim, dim_inner), nn.GELU(), nn.Identity(), nn.Linear(dim_inner, dim), nn.Identity()
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.net(x)


class Attention(nn.Module):
    def __init__(self, dim: int, heads: int, dim_head: int, rotary_embed: RotaryEmbedding) -> None:
        super().__init__()
        self.heads = heads
        dim_inner = heads * dim_head
        self.rotary_embed = rotary_embed
        self.norm = RMSNorm(dim)
        self.to_qkv = nn.Linear(dim, dim_inner * 3, bias=False)
        self.to_gates = nn.Linear(dim, heads)
        self.to_out = nn.Sequential(nn.Linear(dim_inner, dim, bias=False), nn.Identity())

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x = self.norm(x)
        qkv = rearrange(self.to_qkv(x), "b n (qkv h d) -> qkv b h n d", qkv=3, h=self.heads)
        q, k = self.rotary_embed.rotate(qkv[:2])  # queries and keys in one pass
        out = F.scaled_dot_product_attention(q, k, qkv[2])
        gates = self.to_gates(x)
        out = out * rearrange(gates, "b n h -> b h n 1").sigmoid()
        return self.to_out(rearrange(out, "b h n d -> b n (h d)"))


class Transformer(nn.Module):
    def __init__(self, *, dim: int, depth: int, dim_head: int, heads: int, ff_mult: int,
                 rotary_embed: RotaryEmbedding) -> None:
        super().__init__()
        self.layers = nn.ModuleList(
            nn.ModuleList([Attention(dim, heads, dim_head, rotary_embed), FeedForward(dim, ff_mult)])
            for _ in range(depth)
        )
        self.norm = nn.Identity()  # upstream norm_output=False inside BS-RoFormer

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        for attn, ff in self.layers:
            x = attn(x) + x
            x = ff(x) + x
        return self.norm(x)


class BandSplit(nn.Module):
    def __init__(self, dim: int, dim_inputs: Sequence[int]) -> None:
        super().__init__()
        self.dim_inputs = tuple(dim_inputs)
        self.to_features = nn.ModuleList(nn.Sequential(RMSNorm(d), nn.Linear(d, dim)) for d in self.dim_inputs)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        parts = x.split(self.dim_inputs, dim=-1)
        return torch.stack([net(p) for p, net in zip(parts, self.to_features, strict=True)], dim=-2)


def _mlp(dim_in: int, dim_out: int, dim_hidden: int, depth: int) -> nn.Sequential:
    dims = (dim_in, *((dim_hidden,) * (depth - 1)), dim_out)
    layers: list[nn.Module] = []
    for i, (a, b) in enumerate(zip(dims[:-1], dims[1:], strict=True)):
        layers.append(nn.Linear(a, b))
        if i < len(dims) - 2:
            layers.append(nn.Tanh())
    return nn.Sequential(*layers)


class MaskEstimator(nn.Module):
    def __init__(self, dim: int, dim_inputs: Sequence[int], depth: int, mlp_expansion_factor: int) -> None:
        super().__init__()
        self.dim_inputs = tuple(dim_inputs)
        hidden = dim * mlp_expansion_factor
        self.to_freqs = nn.ModuleList(
            nn.Sequential(_mlp(dim, d * 2, hidden, depth), nn.GLU(dim=-1)) for d in self.dim_inputs
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        bands = x.unbind(dim=-2)
        return torch.cat([mlp(b) for b, mlp in zip(bands, self.to_freqs, strict=True)], dim=-1)


class FusedMaskEstimators(nn.Module):
    """All stems' mask estimators evaluated with batched matmuls instead of bands x stems MLPs.

    Equivalent to ``torch.stack([est(x) for est in estimators], dim=1)`` for the depth-2 MLP
    (Linear -> Tanh -> Linear -> GLU) that published BS-RoFormer checkpoints use.  Per stem,
    the first layer is one batched matmul over all bands, and the second layer one batched
    matmul per run of consecutive bands with equal width (7 runs for the usual 62 bands).
    Stems are processed one at a time to keep the hidden activations small (~150 MB).
    """

    def __init__(self, estimators: Sequence[MaskEstimator], dtype: torch.dtype | None = None) -> None:
        super().__init__()
        self.dim_inputs = estimators[0].dim_inputs
        self.num_stems = len(estimators)
        for est in estimators:
            for seq in est.to_freqs:
                if len(seq[0]) != 3:
                    raise ValueError("fused mask estimators support depth-2 MLPs only")
        # (stems, bands, dim, hidden) and (stems, bands, 1, hidden)
        self.register_buffer("w1", torch.stack([
            torch.stack([seq[0][0].weight.detach().t() for seq in est.to_freqs]) for est in estimators
        ]).contiguous())
        self.register_buffer("b1", torch.stack([
            torch.stack([seq[0][0].bias.detach() for seq in est.to_freqs]) for est in estimators
        ]).unsqueeze(2).contiguous())
        # Runs of consecutive bands with the same width: (first band, count, width, offset).
        self.runs: list[tuple[int, int, int, int]] = []
        offset = 0
        i = 0
        while i < len(self.dim_inputs):
            j = i
            while j < len(self.dim_inputs) and self.dim_inputs[j] == self.dim_inputs[i]:
                j += 1
            width = self.dim_inputs[i]
            self.runs.append((i, j - i, width, offset))
            offset += (j - i) * width
            i = j
        self.total = offset
        for ri, (first, count, _width, _off) in enumerate(self.runs):
            idx = range(first, first + count)
            self.register_buffer(f"w2_{ri}", torch.stack([
                torch.stack([est.to_freqs[i][0][2].weight.detach().t() for i in idx]) for est in estimators
            ]).contiguous())  # (stems, count, hidden, 2*width)
            self.register_buffer(f"b2_{ri}", torch.stack([
                torch.stack([est.to_freqs[i][0][2].bias.detach() for i in idx]) for est in estimators
            ]).unsqueeze(2).contiguous())  # (stems, count, 1, 2*width)
        if dtype is not None:  # store the weights only in the dtype they will be used in
            for name, buf in list(self.named_buffers()):
                setattr(self, name, buf.to(dtype))
        self._cast: dict[torch.dtype, list[torch.Tensor]] = {}

    def _weights(self, dtype: torch.dtype) -> list[torch.Tensor]:
        """Buffers in the compute dtype (converted once, not on every chunk)."""
        names = ["w1", "b1"] + [f"{p}_{i}" for i in range(len(self.runs)) for p in ("w2", "b2")]
        if self.w1.dtype == dtype:
            return [getattr(self, n) for n in names]
        hit = self._cast.get(dtype)
        if hit is None:
            hit = [getattr(self, n).to(dtype) for n in names]
            self._cast[dtype] = hit
        return hit

    def _apply(self, fn, recurse=True):  # torch hook: moving or casting invalidates the cache
        self._cast = {}
        return super()._apply(fn, recurse)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # x: (b, t, bands, dim) -> masks (b, stems, t, total)
        b, t = x.shape[:2]
        dtype = torch.get_autocast_dtype(x.device.type) if torch.is_autocast_enabled(x.device.type) else x.dtype
        weights = self._weights(dtype)
        w1, b1, rest = weights[0], weights[1], weights[2:]
        xb = rearrange(x, "b t f d -> f (b t) d").to(dtype)  # (bands, bt, dim)
        out = torch.empty((self.num_stems, b * t, self.total), device=x.device, dtype=dtype)
        for s in range(self.num_stems):
            h = torch.tanh(torch.baddbmm(b1[s], xb, w1[s]))  # (bands, bt, hidden)
            for ri, (first, count, width, offset) in enumerate(self.runs):
                w2, b2 = rest[2 * ri], rest[2 * ri + 1]
                y = F.glu(torch.baddbmm(b2[s], h[first:first + count], w2[s]), dim=-1)  # (count, bt, width)
                out[s, :, offset:offset + count * width] = rearrange(y, "g n w -> n (g w)")
        return rearrange(out, "n (b t) f -> b n t f", b=b)


class BSRoformer(nn.Module):
    def __init__(
        self,
        dim: int,
        *,
        depth: int,
        stereo: bool = False,
        num_stems: int = 1,
        time_transformer_depth: int = 2,
        freq_transformer_depth: int = 2,
        linear_transformer_depth: int = 0,
        freqs_per_bands: Sequence[int],
        dim_head: int = 64,
        heads: int = 8,
        dim_freqs_in: int = 1025,
        stft_n_fft: int = 2048,
        stft_hop_length: int = 512,
        stft_win_length: int = 2048,
        stft_normalized: bool = False,
        zero_dc: bool = True,
        mask_estimator_depth: int = 2,
        mlp_expansion_factor: int = 4,
        skip_connection: bool = False,
        **_training_only: object,
    ) -> None:
        super().__init__()
        if linear_transformer_depth:
            raise ValueError("linear-attention BS-RoFormer variants are not supported")
        if skip_connection:
            raise ValueError("skip-connection BS-RoFormer variants are not supported")
        self.stereo = stereo
        self.audio_channels = 2 if stereo else 1
        self.num_stems = num_stems
        self.zero_dc = zero_dc

        time_rotary = RotaryEmbedding(dim_head)
        freq_rotary = RotaryEmbedding(dim_head)
        common = dict(dim=dim, dim_head=dim_head, heads=heads, ff_mult=4)
        self.layers = nn.ModuleList(
            nn.ModuleList([
                Transformer(depth=time_transformer_depth, rotary_embed=time_rotary, **common),
                Transformer(depth=freq_transformer_depth, rotary_embed=freq_rotary, **common),
            ])
            for _ in range(depth)
        )
        self.final_norm = RMSNorm(dim)

        self.stft_kwargs = dict(n_fft=stft_n_fft, hop_length=stft_hop_length, win_length=stft_win_length,
                                normalized=stft_normalized)
        self.stft_win_length = stft_win_length
        n_freqs = stft_n_fft // 2 + 1
        if sum(freqs_per_bands) != n_freqs or n_freqs != dim_freqs_in:
            raise ValueError(f"freqs_per_bands must sum to {n_freqs}, got {sum(freqs_per_bands)}")
        dims_in = tuple(2 * f * self.audio_channels for f in freqs_per_bands)
        self.band_split = BandSplit(dim, dims_in)
        self.mask_estimators = nn.ModuleList(
            MaskEstimator(dim, dims_in, mask_estimator_depth, mlp_expansion_factor) for _ in range(num_stems)
        )
        self.fused_masks: FusedMaskEstimators | None = None
        self.register_buffer("stft_window", torch.hann_window(stft_win_length, device="cpu"), persistent=False)

    def fuse(self, dtype: torch.dtype | None = None, drop_unfused: bool = False) -> None:
        """Precompute the batched mask-estimator weights (call after loading the state dict).

        ``dtype`` stores them in the compute precision; ``drop_unfused`` frees the original
        per-band modules (their weights would otherwise be held twice).
        """
        self.fused_masks = FusedMaskEstimators(list(self.mask_estimators), dtype)
        if drop_unfused:
            self.mask_estimators = nn.ModuleList()

    def _stft(self, audio: torch.Tensor) -> torch.Tensor:
        window = self.stft_window.to(audio.device)
        try:
            spec = torch.stft(audio, **self.stft_kwargs, window=window, return_complex=True)
        except (RuntimeError, NotImplementedError):  # backend without complex STFT support
            spec = torch.stft(audio.cpu(), **self.stft_kwargs, window=window.cpu(), return_complex=True).to(audio.device)
        return torch.view_as_real(spec)

    def _istft(self, spec: torch.Tensor, length: int) -> torch.Tensor:
        window = self.stft_window.to(spec.device)
        try:
            return torch.istft(spec, **self.stft_kwargs, window=window, return_complex=False, length=length)
        except (RuntimeError, NotImplementedError):
            out = torch.istft(spec.cpu(), **self.stft_kwargs, window=window.cpu(), return_complex=False, length=length)
            return out.to(spec.device)

    def forward(self, raw_audio: torch.Tensor) -> torch.Tensor:
        """(batch, channels, samples) -> (batch, stems, channels, samples)."""
        device = raw_audio.device
        if raw_audio.ndim == 2:
            raw_audio = raw_audio.unsqueeze(1)
        b, channels, length = raw_audio.shape
        if channels != self.audio_channels:
            raise ValueError(f"model expects {self.audio_channels} channel(s), got {channels}")

        with _autocast_off(device):
            spec = self._stft(raw_audio.float().reshape(b * channels, length))  # (b*s, f, t, 2)
            spec = rearrange(spec, "(b s) f t c -> b (f s) t c", s=channels)

        x = rearrange(spec, "b f t c -> b t (f c)")
        x = self.band_split(x)  # (b, t, bands, dim)

        for time_transformer, freq_transformer in self.layers:
            x = rearrange(x, "b t f d -> b f t d")
            bb, ff = x.shape[0], x.shape[1]
            x = time_transformer(x.reshape(bb * ff, *x.shape[2:])).reshape(bb, ff, *x.shape[2:])
            x = rearrange(x, "b f t d -> b t f d")
            bb, tt = x.shape[0], x.shape[1]
            x = freq_transformer(x.reshape(bb * tt, *x.shape[2:])).reshape(bb, tt, *x.shape[2:])

        x = self.final_norm(x)
        if self.fused_masks is not None:
            mask = self.fused_masks(x)
        else:
            mask = torch.stack([est(x) for est in self.mask_estimators], dim=1)

        with _autocast_off(device):
            mask = rearrange(mask.float(), "b n t (f c) -> b n f t c", c=2)
            spec_c = torch.view_as_complex(rearrange(spec, "b f t c -> b 1 f t c").contiguous())
            masked = spec_c * torch.view_as_complex(mask.contiguous())
            masked = rearrange(masked, "b n (f s) t -> (b n s) f t", s=channels)
            if self.zero_dc:
                masked[:, 0] = 0.0
            audio = self._istft(masked, length)
            return rearrange(audio, "(b n s) t -> b n s t", s=channels, n=self.num_stems)
