"""Audio features for structure analysis: constant-Q chroma and MFCC, plus beat syncing.

Implemented with numpy/scipy only. librosa would be the usual choice, but it hard-depends on
numba, whose wheel cannot be installed by uv on this exFAT volume (macOS writes a ``._numba``
AppleDouble file into the wheel's ``.data/scripts`` folder, which fails uv's RECORD check).

* :func:`cqt` is a multirate constant-Q transform in the style of Brown & Puckette (1992) and
  librosa: one bank of Hann-windowed complex kernels, built for the top octave and applied by
  FFT; each lower octave reuses the same bank on a signal decimated by two (soxr), with the hop
  halved so that all octaves share one frame grid. Kernels are L1-normalised, so a sinusoid of
  amplitude A at a bin's centre frequency gives |C| = A/2 in every octave.
* :func:`chroma_from_cqt` folds 3 bins per semitone into 12 pitch classes after estimating the
  tuning offset (to a third of a semitone) from where the energy sits within each semitone.
* :func:`mfcc` is the usual log-mel DCT-II (Slaney mel filters, orthonormal DCT).
"""

from __future__ import annotations

import math

import numpy as np
import scipy.fft
import scipy.signal
import soxr
from numpy.lib.stride_tricks import sliding_window_view

C1_HZ = 440.0 * 2.0 ** ((24 - 69) / 12)  # 32.70 Hz, MIDI 24


def _frames(y: np.ndarray, n_fft: int, hop: int, n_frames: int) -> np.ndarray:
    """Centred frames (``center=True`` convention): frame t covers y[t*hop - n_fft/2 : ...]."""
    pad = n_fft // 2
    need = (n_frames - 1) * hop + n_fft
    padded = np.zeros(max(need, len(y) + 2 * pad), dtype=np.float32)
    padded[pad:pad + len(y)] = y
    return sliding_window_view(padded, n_fft)[::hop][:n_frames]


def n_frames_for(n_samples: int, hop: int) -> int:
    return 1 + n_samples // hop


def mel_power(y: np.ndarray, sr: int, n_fft: int = 2048, hop: int = 512, n_mels: int = 128) -> np.ndarray:
    """Mel power spectrogram (Slaney filters over |STFT|^2, periodic Hann), shape (n_mels, frames).

    Computed in blocks of frames, so the full (1 + n_fft/2, frames) power spectrogram is never
    held in memory (it would be ~0.6 GB per hour of audio).
    """
    n = n_frames_for(len(y), hop)
    window = scipy.signal.get_window("hann", n_fft, fftbins=True).astype(np.float32)
    fb = mel_filterbank(sr, n_fft, n_mels)
    out = np.empty((n_mels, n), dtype=np.float32)
    step = 2048  # frames per block keeps the temporary complex array small
    frames = _frames(y, n_fft, hop, n)
    for s in range(0, n, step):
        block = scipy.fft.rfft(frames[s:s + step] * window, axis=1)
        out[:, s:s + step] = fb @ (block.real ** 2 + block.imag ** 2).T
    return out


# --------------------------------------------------------------------------- #
# Constant-Q transform
# --------------------------------------------------------------------------- #


def _cqt_kernel_bank(freqs: np.ndarray, sr: float, q: float) -> tuple[np.ndarray, int]:
    """FFT-domain kernels (bins x (n_fft/2 + 1)), conjugated, for frequencies ``freqs`` at ``sr``."""
    lengths = np.ceil(q * sr / freqs).astype(int)
    n_fft = int(2 ** math.ceil(math.log2(lengths.max())))
    bank = np.zeros((len(freqs), n_fft), dtype=np.complex128)
    for k, (f, n) in enumerate(zip(freqs, lengths)):
        w = scipy.signal.get_window("hann", n, fftbins=True)
        t = np.arange(n) - (n - 1) / 2.0
        kern = w * np.exp(2j * np.pi * f * t / sr) / w.sum()
        start = n_fft // 2 - n // 2
        bank[k, start:start + n] = kern
    spectra = np.fft.fft(bank, axis=1)[:, : n_fft // 2 + 1]
    # Inner product <frame, kernel> = (1/N) sum_w X(w) conj(K(w)); kernels are analytic, so the
    # positive-frequency half carries (almost) all of the energy.
    return (np.conj(spectra) / n_fft).astype(np.complex64), n_fft


def cqt(y: np.ndarray, sr: int, hop: int = 512, fmin: float = C1_HZ, n_octaves: int = 7,
        bins_per_octave: int = 36, filter_scale: float = 1.0, magnitude: bool = False) -> np.ndarray:
    """CQT, shape (n_octaves * bins_per_octave, frames); bin 0 is ``fmin``.

    Complex64 by default; ``magnitude=True`` returns |C| as float32 (half the memory, which is
    all chroma needs).
    """
    if hop % (2 ** (n_octaves - 1)) != 0:
        raise ValueError("hop must be divisible by 2**(n_octaves - 1)")
    n_bins = n_octaves * bins_per_octave
    top_freqs = fmin * 2.0 ** (np.arange(n_bins - bins_per_octave, n_bins) / bins_per_octave)
    if top_freqs[-1] >= sr / 2:
        raise ValueError("the top CQT bin is above the Nyquist frequency")
    q = filter_scale / (2.0 ** (1.0 / bins_per_octave) - 1.0)
    bank, n_fft = _cqt_kernel_bank(top_freqs, sr, q)
    n = n_frames_for(len(y), hop)
    out = np.zeros((n_bins, n), dtype=np.float32 if magnitude else np.complex64)
    sig = np.asarray(y, dtype=np.float32)
    rate, h = float(sr), hop
    for octave in range(n_octaves):
        hi = n_bins - octave * bins_per_octave
        frames = _frames(sig, n_fft, h, n)
        for s in range(0, n, 4096):
            spec = scipy.fft.rfft(frames[s:s + 4096], axis=1)  # rectangular: kernels carry the window
            block = bank @ spec.T
            out[hi - bins_per_octave:hi, s:s + 4096] = np.abs(block) if magnitude else block
        if octave < n_octaves - 1:
            sig = soxr.resample(sig, rate, rate / 2, quality="HQ").astype(np.float32, copy=False)
            rate /= 2
            h //= 2
    return out


def chroma_from_cqt(c_mag: np.ndarray, bins_per_octave: int = 36) -> tuple[np.ndarray, float]:
    """Fold a CQT magnitude (bin 0 = C) into 12 pitch classes (row 0 = C).

    Returns (chroma, tuning offset in semitones). The tuning offset is chosen from
    {-1/3, 0, +1/3} semitone as the sub-bin position that holds the most energy.
    """
    per = bins_per_octave // 12
    if per * 12 != bins_per_octave or per < 1:
        raise ValueError("bins_per_octave must be a multiple of 12")
    # float32 power (the full-size array), float64 accumulators (the small ones)
    power = np.square(np.asarray(c_mag, dtype=np.float32))
    if per >= 3:
        energy = np.array([power[r::per].sum(dtype=np.float64) for r in range(per)])
        r = int(np.argmax(energy))
        offset = r if r <= per // 2 else r - per  # sub-bins above/below the nominal semitone
    else:
        offset = 0
    n_bins = c_mag.shape[0]
    n_semis = n_bins // per
    chroma = np.zeros((12, c_mag.shape[1]))
    half = per // 2
    for s in range(n_semis):
        centre = s * per + offset
        lo, hi = max(0, centre - half), min(n_bins, centre + half + 1)
        if lo >= hi:
            continue
        chroma[s % 12] += power[lo:hi].sum(axis=0, dtype=np.float64)
    return np.sqrt(chroma), offset / per


# --------------------------------------------------------------------------- #
# MFCC
# --------------------------------------------------------------------------- #


def _hz_to_mel(f: np.ndarray) -> np.ndarray:
    """Slaney's mel scale: linear below 1 kHz, logarithmic above."""
    f = np.asarray(f, dtype=np.float64)
    f_sp = 200.0 / 3
    mels = f / f_sp
    min_log_hz, min_log_mel, logstep = 1000.0, 1000.0 / f_sp, math.log(6.4) / 27.0
    return np.where(f >= min_log_hz, min_log_mel + np.log(np.maximum(f, 1e-9) / min_log_hz) / logstep, mels)


def _mel_to_hz(m: np.ndarray) -> np.ndarray:
    m = np.asarray(m, dtype=np.float64)
    f_sp = 200.0 / 3
    min_log_hz, min_log_mel, logstep = 1000.0, 1000.0 / f_sp, math.log(6.4) / 27.0
    return np.where(m >= min_log_mel, min_log_hz * np.exp(logstep * (m - min_log_mel)), f_sp * m)


def mel_filterbank(sr: int, n_fft: int, n_mels: int = 128, fmin: float = 0.0, fmax: float | None = None) -> np.ndarray:
    """Slaney-normalised triangular mel filters, shape (n_mels, 1 + n_fft/2)."""
    fmax = sr / 2 if fmax is None else fmax
    fft_freqs = np.linspace(0, sr / 2, n_fft // 2 + 1)
    mel_f = _mel_to_hz(np.linspace(_hz_to_mel(fmin), _hz_to_mel(fmax), n_mels + 2))
    fdiff = np.diff(mel_f)
    ramps = mel_f[:, None] - fft_freqs[None, :]
    weights = np.zeros((n_mels, len(fft_freqs)))
    for i in range(n_mels):
        lower = -ramps[i] / fdiff[i]
        upper = ramps[i + 2] / fdiff[i + 1]
        weights[i] = np.maximum(0, np.minimum(lower, upper))
    weights *= (2.0 / (mel_f[2:n_mels + 2] - mel_f[:n_mels]))[:, None]
    return weights.astype(np.float32)


def mfcc(y: np.ndarray, sr: int, n_mfcc: int = 13, n_fft: int = 2048, hop: int = 512, n_mels: int = 128,
         top_db: float = 80.0) -> np.ndarray:
    """MFCCs, shape (n_mfcc, frames), from a log-power (dB) Slaney mel spectrogram."""
    mel = mel_power(y, sr, n_fft, hop, n_mels)
    db = 10.0 * np.log10(np.maximum(mel, 1e-10))
    db = np.maximum(db, db.max() - top_db)
    return scipy.fft.dct(db, type=2, axis=0, norm="ortho")[:n_mfcc]


# --------------------------------------------------------------------------- #
# Beat-synchronous aggregation
# --------------------------------------------------------------------------- #


def sync(features: np.ndarray, bounds_frames: np.ndarray, aggregate: str = "mean") -> np.ndarray:
    """Aggregate columns of ``features`` (d, T) between consecutive frame bounds.

    ``bounds_frames`` are increasing frame indices delimiting units [b_i, b_{i+1}); a unit
    shorter than one frame takes the frame nearest its start.
    """
    d, t = features.shape
    out = np.empty((d, len(bounds_frames) - 1), dtype=np.float64)
    for i in range(len(bounds_frames) - 1):
        lo = int(min(max(bounds_frames[i], 0), t - 1))
        hi = int(min(max(bounds_frames[i + 1], lo + 1), t))
        block = features[:, lo:hi]
        out[:, i] = np.median(block, axis=1) if aggregate == "median" else block.mean(axis=1)
    return out
