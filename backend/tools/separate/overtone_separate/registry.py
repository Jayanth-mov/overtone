"""Separation models: weights, where to download them, licences and how to run them.

Weights live in ``$OVERTONE_MODELS_DIR/separation/<model id>/``.  Every file is pinned by size
and SHA-256 and can come from more than one mirror.  The quality presets map to models::

    best -> bs_roformer_sw   (6 stems, one pass)
    fast -> htdemucs         (4 stems)

``htdemucs_6s`` and ``htdemucs_ft`` are available with ``--model``.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

CANONICAL_STEMS: tuple[str, ...] = ("vocals", "drums", "bass", "guitar", "piano", "other")

Arch = Literal["bs_roformer", "demucs"]


@dataclass(frozen=True)
class ModelFile:
    name: str  # file name inside the model folder
    size: int
    sha256: str
    urls: tuple[str, ...]


@dataclass(frozen=True)
class ModelSpec:
    id: str  # folder name under models/separation/, also accepted by --model
    title: str  # human-readable; reported as ToolInfo.model
    arch: Arch
    files: tuple[ModelFile, ...]
    sources: tuple[str, ...]  # the model's output order, in canonical stem names
    licence: str
    homepage: str
    config: dict[str, Any] = field(default_factory=dict)  # architecture hyper-parameters
    inference: dict[str, Any] = field(default_factory=dict)  # chunking defaults

    @property
    def stems(self) -> list[str]:
        """Output stems in canonical order."""
        return [s for s in CANONICAL_STEMS if s in self.sources]

    @property
    def download_size(self) -> int:
        return sum(f.size for f in self.files)


_DEMUCS_URL = "https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/"
_HF_SW = "https://huggingface.co/enerjazzer/BS-ROFO-SW-Fixed/resolve/a443a2985534b3bc815ef54a5d446c6a0390f974/"
_AS_MIRROR = "https://github.com/nomadkaraoke/python-audio-separator/releases/download/model-configs/"

# BS-RoFormer SW: hyper-parameters from the published BS-Roformer-SW.yaml (model section).
_SW_BANDS = (2,) * 24 + (4,) * 12 + (12,) * 8 + (24,) * 8 + (48,) * 8 + (128, 129)

MODELS: dict[str, ModelSpec] = {
    "bs_roformer_sw": ModelSpec(
        id="bs_roformer_sw",
        title="BS-RoFormer SW",
        arch="bs_roformer",
        files=(
            ModelFile(
                name="BS-Roformer-SW.ckpt",
                size=699_412_152,
                sha256="24e7d35ee9c64415673d3fd33e06a67cac2c103c5df6267ba1576459c775916e",
                urls=(_HF_SW + "BS-Rofo-SW-Fixed.ckpt", _AS_MIRROR + "BS-Roformer-SW.ckpt"),
            ),
        ),
        # training.instruments in the published config, i.e. the order of the model's outputs
        sources=("bass", "drums", "other", "vocals", "guitar", "piano"),
        licence="weights: licence unknown (community checkpoint by jarredou; also listed as CC BY-NC-SA 4.0) "
                "- personal, non-commercial use only; code: MIT",
        homepage="https://huggingface.co/enerjazzer/BS-ROFO-SW-Fixed",
        config=dict(
            dim=256, depth=12, stereo=True, num_stems=6, time_transformer_depth=1, freq_transformer_depth=1,
            linear_transformer_depth=0, freqs_per_bands=_SW_BANDS, dim_head=64, heads=8, dim_freqs_in=1025,
            stft_n_fft=2048, stft_hop_length=512, stft_win_length=2048, stft_normalized=False,
            mask_estimator_depth=2, mlp_expansion_factor=4, skip_connection=False,
        ),
        # audio.chunk_size and inference.num_overlap from the published config (MSST inference)
        inference=dict(chunk_size=588_800, num_overlap=2),
    ),
    "htdemucs": ModelSpec(
        id="htdemucs",
        title="Demucs htdemucs",
        arch="demucs",
        files=(
            ModelFile(name="955717e8-8726e21a.th", size=84_141_911,
                      sha256="8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4",
                      urls=(_DEMUCS_URL + "955717e8-8726e21a.th",)),
        ),
        sources=("drums", "bass", "other", "vocals"),
        licence="code: MIT; weights: no explicit licence (the Demucs author calls it 'not clear'); "
                "trained on MUSDB18-HQ plus 800 internal songs - treat as non-commercial",
        homepage="https://github.com/adefossez/demucs",
        inference=dict(overlap=0.25),
    ),
    "htdemucs_6s": ModelSpec(
        id="htdemucs_6s",
        title="Demucs htdemucs_6s",
        arch="demucs",
        files=(
            ModelFile(name="5c90dfd2-34c22ccb.th", size=54_996_327,
                      sha256="34c22ccb381c6f9fdbf324f04e1e2fe21aaaf293f5ded163a162697ff9a02ddd",
                      urls=(_DEMUCS_URL + "5c90dfd2-34c22ccb.th",)),
        ),
        sources=("drums", "bass", "other", "vocals", "guitar", "piano"),
        licence="code: MIT; weights: no explicit licence ('likely CC BY-NC') - treat as non-commercial",
        homepage="https://github.com/adefossez/demucs",
        inference=dict(overlap=0.25),
    ),
    "htdemucs_ft": ModelSpec(
        id="htdemucs_ft",
        title="Demucs htdemucs_ft",
        arch="demucs",
        # A bag of four fine-tuned models, one per source (drums, bass, other, vocals).
        files=(
            ModelFile(name="f7e0c4bc-ba3fe64a.th", size=84_141_271,
                      sha256="ba3fe64ae8ef66ac9a4857222ce48efbdc5eb3ad375cb79dd13debee5aaa4066",
                      urls=(_DEMUCS_URL + "f7e0c4bc-ba3fe64a.th",)),
            ModelFile(name="d12395a8-e57c48e6.th", size=84_141_271,
                      sha256="e57c48e6b0e38af4f7118d7bd08c49f0a0c0edf7d09143bdd902ea0d237303e6",
                      urls=(_DEMUCS_URL + "d12395a8-e57c48e6.th",)),
            ModelFile(name="92cfc3b6-ef3bcb9c.th", size=84_141_271,
                      sha256="ef3bcb9c8b40d14ae5d51b6db2587339cc12c6b77c0be151ce6d69002e087bf2",
                      urls=(_DEMUCS_URL + "92cfc3b6-ef3bcb9c.th",)),
            ModelFile(name="04573f0d-f3cf25b2.th", size=84_141_271,
                      sha256="f3cf25b222c4eed7cd49dd8b2c9597d50c18bd154090f7b919cfa5f93cf22c49",
                      urls=(_DEMUCS_URL + "04573f0d-f3cf25b2.th",)),
        ),
        sources=("drums", "bass", "other", "vocals"),
        licence="code: MIT; weights: no explicit licence - treat as non-commercial",
        homepage="https://github.com/adefossez/demucs",
        # Bag weights: model i only contributes source i (identity matrix, as in htdemucs_ft.yaml).
        inference=dict(overlap=0.25, bag_weights=[[1.0, 0.0, 0.0, 0.0], [0.0, 1.0, 0.0, 0.0],
                                                  [0.0, 0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]]),
    ),
}

QUALITY_MODELS: dict[str, str] = {"best": "bs_roformer_sw", "fast": "htdemucs"}


def resolve(quality: str, model: str | None = None) -> ModelSpec:
    """The model for ``--quality`` (or an explicit ``--model`` override)."""
    if model:
        try:
            return MODELS[model]
        except KeyError:
            raise ValueError(f"unknown model {model!r}; choose one of {', '.join(MODELS)}") from None
    try:
        return MODELS[QUALITY_MODELS[quality]]
    except KeyError:
        raise ValueError(f"unknown quality {quality!r}; choose fast or best") from None
