"""Frame-wise vocal pitch with SwiftF0 (lars76/swift-f0, MIT, ONNX on the CPU).

SwiftF0 takes 16 kHz mono audio and returns one frame per 256 samples (16 ms), frame ``i``
centred on ``i * 16 ms``, with a pitch in Hz, a voicing confidence calibrated so that
>= 0.5 means voiced, and the level of the 32 ms around the frame.  The model (~14k
parameters) ships inside the ``swift-f0`` wheel; it runs at well over 100x real time.
"""

from __future__ import annotations

from dataclasses import dataclass
from importlib.metadata import version as _pkg_version

import numpy as np

SAMPLE_RATE = 16000
# Search range for sung F0: a low bass (A1, 55 Hz) up to G6 (1568 Hz).  Narrower than the
# model's own 46.9-2093.8 Hz, which keeps the tracker off sub-harmonic rumble and whistles.
FMIN_HZ = 50.0
FMAX_HZ = 1600.0


@dataclass
class PitchTrack:
    hop_s: float
    t0_s: float
    hz: np.ndarray  # pitch per frame (the model's estimate even where unvoiced)
    confidence: np.ndarray  # 0..1
    loudness_db: np.ndarray  # dBFS of the 32 ms around each frame


def model_name() -> str:
    try:
        return f"swift-f0 {_pkg_version('swift-f0')}"
    except Exception:  # pragma: no cover - metadata missing
        return "swift-f0"


def model_path() -> str:
    """Location of the bundled ONNX model (for setup's report)."""
    import swift_f0

    import os

    return os.path.join(os.path.dirname(swift_f0.__file__), "model.onnx")


def track(samples: np.ndarray, sample_rate: int = SAMPLE_RATE, threads: int | None = None) -> PitchTrack:
    """Run SwiftF0 on mono float32 audio (resampled to 16 kHz if needed)."""
    from swift_f0 import FRAME_PERIOD, SwiftF0

    if samples.size == 0:
        raise ValueError("audio is empty")
    detector = SwiftF0(threads=threads)
    result = detector.detect(samples, sample_rate, fmin=FMIN_HZ, fmax=FMAX_HZ)
    t0 = float(result.timestamps[0]) if len(result.timestamps) else 0.0
    return PitchTrack(
        hop_s=float(FRAME_PERIOD),
        t0_s=t0,
        hz=np.asarray(result.pitch_hz, dtype=np.float64),
        confidence=np.clip(np.asarray(result.confidence, dtype=np.float64), 0.0, 1.0),
        loudness_db=np.asarray(result.loudness_db, dtype=np.float64),
    )
