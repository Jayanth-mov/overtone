"""Basic Pitch (Spotify, Apache-2.0) on ONNX Runtime: audio -> frame/onset posteriorgrams -> notes.

We use the ICASSP-2022 model that ships in the pinned ``basic-pitch==0.4.0`` wheel, in its
ONNX form, and never import TensorFlow, Core ML or librosa.  Two parts of the upstream
package are re-implemented here:

* **Windowing and frame times** (upstream ``basic_pitch.inference``): the audio is cut into
  2 s windows (43 844 samples at 22 050 Hz) that overlap by 30 frames; half of the overlap is
  dropped from each side when the windows are stitched back together.  Upstream converts
  stitched frames to seconds with a per-172-frame correction plus a "magic" 1.8 ms; here the
  exact time of every stitched frame is computed from the windowing arithmetic (each window
  contributes 142 frames but advances 188 samples less than 142 hops), and any remaining
  model latency is a measured constant (:data:`FRAME_LATENCY_S`).
* **Note creation** (upstream ``basic_pitch.note_creation.output_to_notes_polyphonic``):
  the same algorithm -- onset peaks above a threshold start notes, which last while the
  frame activation stays above a threshold; then the "melodia trick" turns leftover frame
  energy into notes -- ported with the same semantics, plus bookkeeping (onset strength,
  whether a note had an onset) that our part-specific post-processing uses.  The melodia
  pass visits cells in descending order once instead of re-scanning the whole matrix for
  its maximum after every note, which gives identical notes in O(N log N).

Copyright notice for the ported parts: Copyright 2022 Spotify AB, licensed under the
Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import numpy as np

SAMPLE_RATE = 22050
FFT_HOP = 256
WINDOW_FRAMES = 172  # model output frames per window (2 s of audio, centred frames)
WINDOW_SAMPLES = SAMPLE_RATE * 2 - FFT_HOP  # 43 844
OVERLAP_FRAMES = 30
OVERLAP_SAMPLES = OVERLAP_FRAMES * FFT_HOP  # 7 680
WINDOW_HOP = WINDOW_SAMPLES - OVERLAP_SAMPLES  # 36 164
KEEP_FRAMES = WINDOW_FRAMES - OVERLAP_FRAMES  # 142 stitched frames per window
MIDI_OFFSET = 21  # pitch bin 0 = A0
N_PITCHES = 88

# Constant subtracted from every frame time.  On the synthetic fixtures the median onset error
# of matched guitar notes is +5 ms (bass, before onset refinement: +8 / -3 ms), under half a
# frame (11.6 ms) and not consistent across instruments, so no correction is applied.
FRAME_LATENCY_S = 0.0

_INPUT = "serving_default_input_2:0"
_OUTPUTS = {"note": "StatefulPartitionedCall:1", "onset": "StatefulPartitionedCall:2",
            "contour": "StatefulPartitionedCall:0"}


@dataclass
class Posteriorgram:
    """Model output stitched over the whole file."""

    frames: np.ndarray  # [T, 88] note ("frame") activation, 0..1
    onsets: np.ndarray  # [T, 88] onset activation, 0..1
    times: np.ndarray  # [T] seconds: the time each frame is centred on

    @property
    def n_frames(self) -> int:
        return int(self.frames.shape[0])

    def time_of(self, idx: int) -> float:
        return float(self.times[min(max(idx, 0), self.times.size - 1)])


def frame_times(n_frames: int, latency_s: float = FRAME_LATENCY_S) -> np.ndarray:
    """Exact centre time of each stitched frame (see the module docstring)."""
    k = np.arange(n_frames, dtype=np.float64)
    window = np.floor(k / KEEP_FRAMES)
    shift = KEEP_FRAMES * FFT_HOP - WINDOW_HOP  # 188 samples
    return (k * FFT_HOP - window * shift) / SAMPLE_RATE - latency_s


class BasicPitchModel:
    """The ONNX model on ONNX Runtime (CPU: deterministic, and fast enough for a whole song)."""

    def __init__(self, onnx_path: Path, threads: int = 0) -> None:
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        if threads > 0:
            opts.intra_op_num_threads = threads
        self.session = ort.InferenceSession(str(onnx_path), sess_options=opts, providers=["CPUExecutionProvider"])
        inputs = {i.name for i in self.session.get_inputs()}
        outputs = {o.name for o in self.session.get_outputs()}
        if _INPUT not in inputs or not set(_OUTPUTS.values()) <= outputs:
            raise RuntimeError(f"unexpected Basic Pitch ONNX signature: inputs {sorted(inputs)}, outputs {sorted(outputs)}")
        self.device = "cpu"

    def predict(self, audio_22k: np.ndarray, batch: int = 16,
                progress: Callable[[float, str], None] | None = None) -> Posteriorgram:
        """Run the model over a mono 22 050 Hz signal."""
        x = np.asarray(audio_22k, dtype=np.float32).reshape(-1)
        n_orig = x.shape[0]
        padded = np.concatenate([np.zeros(OVERLAP_SAMPLES // 2, dtype=np.float32), x])
        starts = list(range(0, padded.shape[0], WINDOW_HOP))
        names = [_OUTPUTS["note"], _OUTPUTS["onset"]]
        notes_out, onsets_out = [], []
        for b0 in range(0, len(starts), batch):
            chunk = starts[b0:b0 + batch]
            windows = np.zeros((len(chunk), WINDOW_SAMPLES, 1), dtype=np.float32)
            for j, s in enumerate(chunk):
                seg = padded[s:s + WINDOW_SAMPLES]
                windows[j, :seg.shape[0], 0] = seg
            note, onset = self.session.run(names, {_INPUT: windows})
            notes_out.append(note)
            onsets_out.append(onset)
            if progress is not None:
                done = min(b0 + batch, len(starts))
                progress(done / len(starts), f"Basic Pitch ({done}/{len(starts)} windows)")
        half = OVERLAP_FRAMES // 2
        frames = np.concatenate(notes_out)[:, half:-half, :].reshape(-1, N_PITCHES)
        onsets = np.concatenate(onsets_out)[:, half:-half, :].reshape(-1, N_PITCHES)
        times = frame_times(frames.shape[0])
        # Keep the frames that are centred inside the original signal.
        keep = int(np.searchsorted(times, n_orig / SAMPLE_RATE, side="left"))
        keep = max(1, min(keep, frames.shape[0]))
        return Posteriorgram(frames=np.ascontiguousarray(frames[:keep], dtype=np.float32),
                             onsets=np.ascontiguousarray(onsets[:keep], dtype=np.float32),
                             times=times[:keep])


@dataclass
class DecodeParams:
    """Note-creation settings.  The defaults are upstream's (``basic-pitch`` CLI defaults)."""

    onset_threshold: float = 0.5
    frame_threshold: float = 0.3
    min_note_frames: int = 11  # a note must last MORE than this many frames (upstream semantics)
    min_midi: int = 21
    max_midi: int = 108
    infer_onsets: bool = True
    melodia_trick: bool = True
    energy_tolerance: int = 11  # frames below the frame threshold tolerated inside a note
    # Our addition (0 = off, upstream behaviour): two onset peaks of one pitch at most this
    # many frames apart, with no real dip in the onset activation between them, are one onset
    # (the earlier is kept).  Low notes often show a broad double bump; upstream keeps both,
    # and the earlier one then loses its note to the later one, so the note starts late.
    merge_peak_frames: int = 0
    merge_dip_ratio: float = 0.8  # "no real dip": the minimum between stays above ratio x the smaller peak


@dataclass
class NoteEvent:
    start_frame: int
    end_frame: int  # exclusive
    midi: int
    amplitude: float  # mean frame activation over the note, 0..1
    onset_strength: float  # onset activation at the start (0 for melodia-trick notes)
    has_onset: bool


def infer_onsets(onsets: np.ndarray, frames: np.ndarray, n_diff: int = 2) -> np.ndarray:
    """Upstream ``get_infered_onsets``: add onsets where the frame activation jumps up.

    Computed in float64, as upstream does (its zero padding is float64), so thresholds
    compare identically.
    """
    diffs = []
    for n in range(1, n_diff + 1):
        shifted = np.concatenate([np.zeros((n, frames.shape[1]), dtype=np.float64), frames])
        diffs.append(shifted[n:, :] - shifted[:-n, :])
    frame_diff = np.min(diffs, axis=0)
    frame_diff[frame_diff < 0] = 0
    frame_diff[:n_diff, :] = 0
    peak = float(np.max(frame_diff))
    if peak > 0:
        frame_diff = float(np.max(onsets)) * frame_diff / peak
    return np.maximum(onsets, frame_diff)


def decode_notes(pg: Posteriorgram, params: DecodeParams) -> list[NoteEvent]:
    """Upstream ``output_to_notes_polyphonic`` with the same semantics (see module docstring)."""
    frames = pg.frames.astype(np.float32, copy=True)
    onsets = pg.onsets.astype(np.float32, copy=True)
    n_frames = frames.shape[0]
    if n_frames < 3:
        return []
    lo = max(0, params.min_midi - MIDI_OFFSET)
    hi = min(N_PITCHES, params.max_midi - MIDI_OFFSET + 1)
    frames[:, :lo] = 0
    frames[:, hi:] = 0
    onsets[:, :lo] = 0
    onsets[:, hi:] = 0
    if params.infer_onsets:
        onsets = infer_onsets(onsets, frames)

    # Strict local maxima in time (scipy.signal.argrelmax(axis=0) semantics) above threshold.
    peak = np.zeros_like(onsets, dtype=bool)
    peak[1:-1] = (onsets[1:-1] > onsets[:-2]) & (onsets[1:-1] > onsets[2:])
    peak &= onsets >= params.onset_threshold
    if params.merge_peak_frames > 0:
        _merge_close_peaks(onsets, peak, params.merge_peak_frames, params.merge_dip_ratio)
    t_idx, f_idx = np.nonzero(peak)  # row-major: time ascending, then pitch ascending
    order = np.lexsort((f_idx, t_idx))[::-1]  # backwards in time (and pitch), as upstream

    remaining = frames.copy()
    thr = params.frame_threshold
    tol = params.energy_tolerance
    last = n_frames - 1
    events: list[NoteEvent] = []
    for t0, f in zip(t_idx[order], f_idx[order]):
        t0 = int(t0)
        f = int(f)
        if t0 >= last:
            continue
        i = t0 + 1
        k = 0
        col = remaining[:, f]
        while i < last and k < tol:
            k = k + 1 if col[i] < thr else 0
            i += 1
        i -= k
        if i - t0 <= params.min_note_frames:
            continue
        remaining[t0:i, max(f - 1, 0):min(f + 2, N_PITCHES)] = 0
        events.append(NoteEvent(t0, i, f + MIDI_OFFSET, float(frames[t0:i, f].mean()),
                                float(onsets[t0, f]), True))

    if params.melodia_trick:
        events.extend(_melodia(frames, remaining, params))
    events.sort(key=lambda e: (e.start_frame, e.midi))
    return events


def _merge_close_peaks(onsets: np.ndarray, peak: np.ndarray, max_frames: int, dip_ratio: float) -> None:
    """Drop (in place) onset peaks that continue an earlier peak of the same pitch without a dip."""
    for f in np.flatnonzero(peak.any(axis=0)):
        times = np.flatnonzero(peak[:, f])
        if times.size < 2:
            continue
        kept = int(times[0])
        for t in times[1:]:
            t = int(t)
            if t - kept <= max_frames:
                floor = float(onsets[kept:t + 1, f].min())
                if floor >= dip_ratio * min(float(onsets[kept, f]), float(onsets[t, f])):
                    peak[t, f] = False
                    continue
            kept = t


def _melodia(frames: np.ndarray, remaining: np.ndarray, params: DecodeParams) -> list[NoteEvent]:
    """Leftover frame energy -> notes, loudest cell first (upstream's melodia trick)."""
    thr = params.frame_threshold
    tol = params.energy_tolerance
    n_frames = remaining.shape[0]
    flat = remaining.reshape(-1)
    cand = np.flatnonzero(flat > thr)
    if cand.size == 0:
        return []
    # Descending by value; ties in row-major order, like repeated np.argmax would visit them.
    cand = cand[np.lexsort((cand, -flat[cand]))]
    events: list[NoteEvent] = []
    for c in cand:
        t_mid, f = divmod(int(c), N_PITCHES)
        if remaining[t_mid, f] <= thr:
            continue  # zeroed by an earlier note (values only ever drop to 0)
        remaining[t_mid, f] = 0
        f_lo, f_hi = max(f - 1, 0), min(f + 2, N_PITCHES)
        i = t_mid + 1
        k = 0
        while i < n_frames - 1 and k < tol:
            k = k + 1 if remaining[i, f] < thr else 0
            remaining[i, f_lo:f_hi] = 0
            i += 1
        i_end = i - 1 - k
        i = t_mid - 1
        k = 0
        while i > 0 and k < tol:
            k = k + 1 if remaining[i, f] < thr else 0
            remaining[i, f_lo:f_hi] = 0
            i -= 1
        i_start = i + 1 + k
        if i_end - i_start <= params.min_note_frames:
            continue
        events.append(NoteEvent(i_start, i_end, f + MIDI_OFFSET, float(frames[i_start:i_end, f].mean()), 0.0, False))
    return events
