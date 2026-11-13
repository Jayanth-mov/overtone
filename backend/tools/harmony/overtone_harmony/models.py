"""The two chord recognisers, wrapped to produce :class:`~overtone_harmony.decode.FrameScores`.

* ``ismir2019``: Jiang, Chen, Xia, "Large-vocabulary chord transcription via chord structure
  decomposition" (ISMIR 2019), five CNN+BiLSTM models averaged; a chord's score is the sum of
  the log-probabilities of its parts (triad+root, bass, 7th, 9th, 11th, 13th), restricted to a
  chord dictionary ("submission": 25 chord types incl. inversions, the upstream default).
* ``btc``: Park et al., "A Bi-directional Transformer for Musical Chord Recognition" (ISMIR
  2019), large vocabulary: 12 roots x 14 qualities + N (+ X, "unknown", which is dropped).

Both use 22.05 kHz mono input and librosa constant-Q features, computed with the settings of
the released models (pad_mode="reflect" matches the librosa versions they were trained with).
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import numpy as np

from . import ensure_third_party_on_path, harte
from .decode import FrameScores

SAMPLE_RATE = 22050
LOG_FLOOR = -60.0  # clip log-probabilities so integrals over frames stay finite

Progress = Callable[[float, str | None], None]


def _noop(_f: float, _m: str | None = None) -> None:
    pass


def _torch_device(device: str):
    import torch

    return torch.device(device)


def _log_normalize(scores: np.ndarray) -> np.ndarray:
    m = scores.max(axis=1, keepdims=True)
    lse = m + np.log(np.exp(scores - m).sum(axis=1, keepdims=True))
    return scores - lse


# --------------------------------------------------------------------------- #
# ISMIR 2019 large vocabulary
# --------------------------------------------------------------------------- #

ISMIR_VOCABULARIES = ("submission", "extended", "ismir2017", "full")
# Longest input (frames at 43 frames/s) run through the network in one piece. Instance norm and
# the BiLSTM see the whole song, as upstream does; only very long files are processed in
# overlapping chunks to bound memory (about 0.5 GB of activations per 10 minutes).
ISMIR_MAX_FRAMES = 43 * 60 * 12
ISMIR_CHUNK_OVERLAP = 43 * 30


def ismir2019_features(y: np.ndarray) -> np.ndarray:
    """(frames, 288) magnitude hybrid CQT, F#0 upward, 36 bins/octave, hop 512 (upstream CQTV2)."""
    ensure_third_party_on_path()
    import librosa
    from ismir2019_chord import chordnet as cn

    c = librosa.hybrid_cqt(y, sr=cn.SAMPLE_RATE, hop_length=cn.HOP_LENGTH, fmin=librosa.note_to_hz(cn.CQT_FMIN_NOTE),
                           n_bins=cn.CQT_N_BINS, bins_per_octave=cn.CQT_BINS_PER_OCTAVE, tuning=None,
                           pad_mode="reflect")
    return np.abs(c).T.astype(np.float32)


def _ismir_chunks(n: int) -> list[tuple[int, int, int, int]]:
    """(run_start, run_end, keep_start, keep_end) frame ranges for long inputs."""
    if n <= ISMIR_MAX_FRAMES:
        return [(0, n, 0, n)]
    step = ISMIR_MAX_FRAMES - 2 * ISMIR_CHUNK_OVERLAP
    out = []
    keep = 0
    while keep < n:
        keep_end = min(n, keep + step)
        run_start = max(0, keep - ISMIR_CHUNK_OVERLAP)
        run_end = min(n, keep_end + ISMIR_CHUNK_OVERLAP)
        out.append((run_start, run_end, keep, keep_end))
        keep = keep_end
    return out


def ismir2019_scores(y: np.ndarray, weight_paths: list[Path], device: str, vocabulary: str = "submission",
                     progress: Progress = _noop, features: np.ndarray | None = None) -> FrameScores:
    ensure_third_party_on_path()
    import torch
    from ismir2019_chord import chordnet as cn
    from ismir2019_chord.xhmm_ismir import XHMMDecoder

    if vocabulary not in ISMIR_VOCABULARIES:
        raise ValueError(f"unknown ISMIR 2019 chord vocabulary {vocabulary!r}")
    if features is None:
        progress(0.0, "Computing constant-Q spectrogram")
        features = ismir2019_features(y)
    n = features.shape[0]
    dev = _torch_device(device)
    x_all = torch.from_numpy(features)
    sums: list[np.ndarray] | None = None
    for m, path in enumerate(weight_paths):
        progress(0.3 + 0.6 * m / len(weight_paths), f"Chord model {m + 1}/{len(weight_paths)}")
        state = torch.load(path, map_location="cpu", weights_only=True)
        net = cn.ChordNet()
        net.load_state_dict(state["net"])
        net.to(dev).eval()
        parts: list[list[np.ndarray]] = [[] for _ in range(6)]
        with torch.inference_mode():
            for run_start, run_end, keep_start, keep_end in _ismir_chunks(n):
                out = net.inference(x_all[run_start:run_end].to(dev))
                for k in range(6):
                    parts[k].append(out[k][keep_start - run_start:keep_end - run_start])
        probs = [np.concatenate(p, axis=0).astype(np.float64) for p in parts]
        sums = probs if sums is None else [s + p for s, p in zip(sums, probs)]
        del net, state
    assert sums is not None
    mean = [np.clip(s / len(weight_paths), 1e-12, 1.0) for s in sums]

    progress(0.95, "Scoring chord dictionary")
    template = Path(cn.__file__).with_name("data") / f"{vocabulary}_chord_list.txt"
    names, loglik = XHMMDecoder(template_file=str(template)).get_chord_tag_obs(mean)
    loglik = np.maximum(np.asarray(loglik, dtype=np.float64), LOG_FLOOR * 3)
    labels = [harte.normalize(name) for name in names]
    hop = cn.HOP_LENGTH / cn.SAMPLE_RATE
    times = np.arange(n) * hop  # librosa frames are centred: frame i is at i * hop
    return FrameScores(labels, times, loglik, _log_normalize(loglik), hop, "ismir2019",
                       {"vocabulary": vocabulary, "models": len(weight_paths)})


# --------------------------------------------------------------------------- #
# BTC large vocabulary
# --------------------------------------------------------------------------- #


def btc_features(y: np.ndarray) -> np.ndarray:
    """(frames, 144) log-magnitude CQT, C1 upward, 24 bins/octave, hop 2048 (upstream settings)."""
    ensure_third_party_on_path()
    import librosa
    from btc_ismir19 import vocab as v

    c = librosa.cqt(y, sr=v.SONG_HZ, n_bins=v.N_BINS, bins_per_octave=v.BINS_PER_OCTAVE, hop_length=v.HOP_LENGTH,
                    pad_mode="reflect")
    return np.log(np.abs(c) + 1e-6).T.astype(np.float32)


def _load_btc_checkpoint(path: Path) -> dict:
    import torch

    # The checkpoint stores the feature std as a NumPy float64 scalar, pickled under NumPy 1's
    # module path. Allow exactly the three globals that needs instead of turning off
    # weights_only (the file's SHA-256 was also verified at download).
    allowed = [(np._core.multiarray.scalar, "numpy.core.multiarray.scalar"), np.dtype, np.dtypes.Float64DType]
    with torch.serialization.safe_globals(allowed):
        return torch.load(path, map_location="cpu", weights_only=True)


def btc_scores(y: np.ndarray, weight_path: Path, device: str, progress: Progress = _noop,
               features: np.ndarray | None = None) -> FrameScores:
    ensure_third_party_on_path()
    import torch
    from btc_ismir19 import vocab as v
    from btc_ismir19.btc_model import BTC_model

    if features is None:
        progress(0.0, "Computing constant-Q spectrogram")
        features = btc_features(y)
    progress(0.4, "Running chord transformer")
    ckpt = _load_btc_checkpoint(weight_path)
    mean, std = float(ckpt["mean"]), float(ckpt["std"])
    model = BTC_model(config=v.MODEL_CONFIG)
    model.load_state_dict(ckpt["model"])
    dev = _torch_device(device)
    model.to(dev).eval()

    feats = (features - mean) / std
    n, width = feats.shape[0], v.MODEL_CONFIG["timestep"]
    # 108-frame windows (the model's fixed context, ~10 s) with 50 % overlap; each frame's
    # log-probabilities are averaged over the windows that contain it, weighted towards window
    # centres, which removes the edge effects of upstream's back-to-back windows.
    hop = width // 2
    n_win = max(1, int(np.ceil(max(n - width, 0) / hop)) + 1)
    padded = np.zeros((hop * (n_win - 1) + width, feats.shape[1]), dtype=np.float32)
    padded[:n] = feats
    windows = np.stack([padded[i * hop:i * hop + width] for i in range(n_win)])
    taper = np.hanning(width + 2)[1:-1].astype(np.float64)
    acc = np.zeros((padded.shape[0], v.MODEL_CONFIG["num_chords"]))
    wsum = np.zeros(padded.shape[0])
    with torch.inference_mode():
        for b in range(0, n_win, 64):
            batch = torch.from_numpy(windows[b:b + 64]).to(dev)
            hidden, _ = model.self_attn_layers(batch)
            logp = torch.log_softmax(model.output_layer.output_projection(hidden), dim=-1).float().cpu().numpy()
            for k in range(logp.shape[0]):
                start = (b + k) * hop
                acc[start:start + width] += logp[k] * taper[:, None]
                wsum[start:start + width] += taper
    logp = acc[:n] / np.maximum(wsum[:n, None], 1e-9)

    idx2chord = v.idx2voca_chord()
    keep = [i for i in range(v.MODEL_CONFIG["num_chords"]) if idx2chord[i] != "X"]
    logp = np.maximum(logp[:, keep], LOG_FLOOR)
    logpost = _log_normalize(logp)
    labels = [harte.normalize(idx2chord[i]) for i in keep]
    hop_s = v.HOP_LENGTH / v.SONG_HZ
    times = np.arange(n) * hop_s
    return FrameScores(labels, times, logpost, logpost, hop_s, "btc", {"windows": n_win})
