"""Work-arounds for PyTorch MPS (Apple GPU) bugs that affect separation models.

Conv1d on long inputs
---------------------
With PyTorch 2.15 on macOS 26, ``nn.Conv1d`` on MPS returns wrong values (SNR ~ -3 dB
against the CPU) once the input is 65,536 samples or longer and has more than a few
channels; shorter inputs are exact.  HTDemucs' time branch runs 1-D convolutions over
86,000-sample feature maps, so on MPS its drums and bass come out 13-16 dB too quiet.
:func:`patch_long_conv1d` makes every ``Conv1d`` of a model split long inputs into
overlapping blocks below the limit; a convolution is local, so the result is exact.
"""

from __future__ import annotations

import torch
import torch.nn.functional as F
from torch import nn

#: Longest input (samples) a single MPS Conv1d call is trusted with.
MPS_CONV1D_MAX_INPUT = 65_535


def conv1d_blockwise(conv: nn.Conv1d, x: torch.Tensor, max_input: int = MPS_CONV1D_MAX_INPUT) -> torch.Tensor:
    """``conv(x)`` computed over blocks of at most ``max_input`` input samples."""
    (k,), (s,), (d,) = conv.kernel_size, conv.stride, conv.dilation
    pad = conv.padding
    if isinstance(pad, str) or conv.padding_mode != "zeros":
        raise ValueError("blockwise conv1d supports numeric zero padding only")
    (p,) = pad
    span = d * (k - 1) + 1  # input samples that one output sample depends on
    xp = F.pad(x, (p, p)) if p else x
    length = xp.shape[-1]
    n_out = (length - span) // s + 1
    if n_out <= 0:
        return F.conv1d(xp, conv.weight, conv.bias, s, 0, d, conv.groups)
    per_block = max(1, (max_input - span) // s + 1)
    outs = []
    for o0 in range(0, n_out, per_block):
        o1 = min(n_out, o0 + per_block)
        i0, i1 = o0 * s, (o1 - 1) * s + span
        outs.append(F.conv1d(xp[..., i0:i1], conv.weight, conv.bias, s, 0, d, conv.groups))
    return torch.cat(outs, dim=-1)


class _BlockwiseConv1d(nn.Conv1d):
    """Conv1d that avoids the MPS long-input bug (swapped in via ``__class__``)."""

    def forward(self, x: torch.Tensor) -> torch.Tensor:  # type: ignore[override]
        if x.device.type == "mps" and x.shape[-1] > MPS_CONV1D_MAX_INPUT and not isinstance(self.padding, str) \
                and self.padding_mode == "zeros":
            return conv1d_blockwise(self, x)
        return super().forward(x)


def patch_long_conv1d(model: nn.Module) -> int:
    """Swap every plain ``nn.Conv1d`` in ``model`` for the blockwise version; returns the count."""
    n = 0
    for module in model.modules():
        if type(module) is nn.Conv1d:
            module.__class__ = _BlockwiseConv1d
            n += 1
    return n
