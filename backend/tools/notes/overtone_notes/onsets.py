"""Onset refinement from the stem's audio (SuperFlux onset envelope).

Basic Pitch's onset activation is computed from a constant-Q transform whose kernels get
long at low frequencies (about 200 ms at 80 Hz), so for low notes it rises well before the
pluck: bass notes can come out 50-80 ms early, a third of a 16th note at 100 BPM, enough to
quantize to the wrong grid slot.  The model also fires weak onsets where a held note is
released, and repeatedly inside held, modulated sounds (pads, strings).  An onset envelope
computed from the stem itself has ~6 ms resolution and answers both questions: where exactly
is the transient near the model's onset, and is there a transient at all.

The envelope is SuperFlux (S. Böck and G. Widmer, "Maximum filter vibrato suppression for
onset detection", DAFx 2013): log-magnitude spectral flux against the maximum of the
neighbouring frequency bins a couple of frames earlier, which suppresses the false onsets
that vibrato and tremolo cause in plain spectral flux.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .postprocess import Note


@dataclass
class OnsetEnvelope:
    hop_s: float
    flux: np.ndarray  # rectified log-spectral flux per frame (frame k centred at k * hop_s)
    peaks: np.ndarray  # frame indices of significant local maxima
    threshold: np.ndarray  # adaptive threshold per frame (what "significant" meant)


def onset_envelope(mono: np.ndarray, sr: int, *, n_fft: int = 1024, hop: int = 128, fmax: float = 5000.0,
                   compression: float = 100.0, lag: int = 2, max_bins: int = 3, median_s: float = 1.0,
                   ratio: float = 3.0, delta: float = 0.15, floor: float = 10.0, peak_radius: int = 3) -> OnsetEnvelope:
    """SuperFlux envelope and its significant peaks.

    A peak (local maximum within +-``peak_radius`` frames) is significant when it is at least
    ``ratio`` times the local background (moving median over ``median_s``), exceeds that
    background by ``delta`` x the file's 99th-percentile flux, and reaches ``floor``.  The
    ratio test rejects the texture of held sounds; the delta test rejects small clicks
    (releases, fret noise) among real onsets; the floor rejects tremolo and vibrato ripple in
    a file that has no real onsets at all (where the percentile is itself ripple).  With the
    log compression, a note onset scores tens to hundreds down to about -70 dBFS, ripple a
    few units.
    """
    from scipy.ndimage import maximum_filter1d, median_filter

    x = np.asarray(mono, dtype=np.float32).reshape(-1)
    n_frames = 1 + x.shape[0] // hop
    if x.shape[0] < n_fft or n_frames <= lag + 2:
        empty = np.zeros(max(n_frames, 0), dtype=np.float32)
        return OnsetEnvelope(hop / sr, empty, np.zeros(0, dtype=np.int64), empty)
    padded = np.pad(x, (n_fft // 2, n_fft // 2))
    window = np.hanning(n_fft).astype(np.float32)
    n_bins = min(n_fft // 2 + 1, int(np.ceil(fmax * n_fft / sr)) + 1)
    logmag = np.empty((n_frames, n_bins), dtype=np.float32)
    frames = np.lib.stride_tricks.sliding_window_view(padded, n_fft)[::hop][:n_frames]
    step = 4096  # frames per block: bounded memory for long songs
    for a in range(0, n_frames, step):
        block = frames[a:a + step] * window
        spec = np.abs(np.fft.rfft(block, axis=1)[:, :n_bins]).astype(np.float32)
        logmag[a:a + step] = np.log1p(compression * spec)
    reference = maximum_filter1d(logmag, size=max_bins, axis=1) if max_bins > 1 else logmag
    flux = np.zeros(n_frames, dtype=np.float32)
    flux[lag:] = np.maximum(logmag[lag:] - reference[:-lag], 0.0).sum(axis=1)
    scale = float(np.percentile(flux, 99))
    width = max(3, int(round(median_s * sr / hop)) | 1)
    background = median_filter(flux, size=width, mode="nearest")
    threshold = np.maximum(np.maximum(ratio * background, background + delta * scale), floor)
    is_max = flux == maximum_filter1d(flux, size=2 * peak_radius + 1, mode="nearest")
    peaks = np.flatnonzero(is_max & (flux > threshold))
    return OnsetEnvelope(hop / sr, flux, peaks, threshold.astype(np.float32))


@dataclass
class OnsetRefinement:
    snapped: int = 0  # onsets moved to a transient
    demoted: int = 0  # weak onsets without a transient, now continuations
    promoted: int = 0  # onset-less notes that start at a transient, now onsets


def refine_onsets(notes: list[Note], env: OnsetEnvelope, *, before_s: float = 0.04, after_s: float = 0.12,
                  weak_onset: float = 0.65, min_duration_s: float = 0.03, comparable: float = 0.5,
                  promote: bool = False) -> OnsetRefinement:
    """Snap each note's onset to the first transient near it; demote unconfirmed weak onsets.

    The search window is asymmetric (``before_s`` earlier, ``after_s`` later) because the
    model's error on low notes is early (up to ~90 ms on the fixtures).  Among the peaks in
    the window that are at least ``comparable`` x the strongest one, the earliest wins: not
    simply the strongest, which with a late window can belong to the next note, and not a
    small click (a release) just before the real onset.  A note whose model onset is weaker than
    ``weak_onset`` and has no peak in the window is marked ``has_onset=False``: it is the
    continuation of a held note, which merge_fragments / make_monophonic then absorb.  Only a
    transient that leaves the note at least ``min_duration_s`` counts as the note's own: one
    later than that belongs to the next note.

    ``promote`` (monophonic parts only, where a transient can only belong to the one sounding
    line): a note found without a model onset (the decoder's leftover-energy pass) that has a
    transient in the same window gets that transient as its onset.  Low notes often reach the
    decoder that way, starting early (their activation rises before the pluck) and without an
    onset flag, so make_monophonic would otherwise discard them as artefacts of the previous note.
    """
    stats = OnsetRefinement()
    peak_times = env.peaks * env.hop_s
    for n in notes:
        lo = int(np.searchsorted(peak_times, n.start - before_s, side="left"))
        hi = int(np.searchsorted(peak_times, min(n.start + after_s, n.end - min_duration_s), side="right"))
        if not n.has_onset:
            if promote and hi > lo:
                n.start = max(0.0, _first_comparable(env, peak_times, lo, hi, comparable))
                n.has_onset = True
                stats.promoted += 1
            continue
        if hi > lo:
            t = _first_comparable(env, peak_times, lo, hi, comparable)
            if abs(t - n.start) > 1e-4:
                n.start = max(0.0, t)
                stats.snapped += 1
        elif n.onset_strength < weak_onset:
            n.has_onset = False
            stats.demoted += 1
    return stats


def _first_comparable(env: OnsetEnvelope, peak_times: np.ndarray, lo: int, hi: int, comparable: float) -> float:
    """Time of the earliest peak in ``peaks[lo:hi]`` that is at least ``comparable`` x the strongest."""
    strength = env.flux[env.peaks[lo:hi]]
    first = int(np.flatnonzero(strength >= comparable * strength.max())[0])
    return float(peak_times[lo + first])
