"""Piano transcription with Transkun v2 (Yujia Yan; MIT code and weights, trained on MAESTRO).

Transkun processes 16 s segments with an 8 s hop.  Each segment's mel spectrogram goes
through a transformer, and a semi-Markov CRF decodes note intervals for the 88 keys plus
two pedals (sustain = CC64, soft = CC67), with a velocity and sub-frame onset/offset
refinement for every interval.  We call the model's own ``transcribe`` (so its segment
stitching logic is untouched) and wrap ``transcribeFrames`` only to report progress.

Device: Apple-silicon GPU (MPS) when available and working, else CPU.  If the model fails
on MPS at run time, the whole file is transcribed again on CPU.
"""

from __future__ import annotations

import math
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import numpy as np

SUSTAIN_PEDAL = -64  # transkun encodes pedals as negative "pitches" (minus the MIDI CC number)


@dataclass
class PianoNote:
    start: float
    end: float
    midi: int
    velocity: int


@dataclass
class PianoResult:
    notes: list[PianoNote]
    pedal: list[tuple[float, float]]  # sustain pedal spans
    device: str
    segments: int
    seconds: float  # wall time of the model run


def pick_device(requested: str) -> str:
    """'auto' -> 'mps' when PyTorch can use the Apple GPU, else 'cpu'."""
    import torch

    requested = requested.lower()
    if requested not in ("auto", "mps", "cpu"):
        raise ValueError(f"unknown device {requested!r}")
    mps_ok = bool(getattr(torch.backends, "mps", None)) and torch.backends.mps.is_available()
    if requested == "cpu":
        return "cpu"
    if requested == "mps" and not mps_ok:
        raise RuntimeError("MPS was requested but PyTorch cannot use the Apple GPU on this machine")
    return "mps" if mps_ok else "cpu"


class TranskunModel:
    def __init__(self, weights: Path, conf: Path, device: str, log: Callable[[str, str], None] | None = None) -> None:
        import warnings

        # transkun compiles its CRF decoders with torch.jit.script at import time, which current
        # PyTorch flags as deprecated on every run; it still works, so keep the stage log clean.
        warnings.filterwarnings("ignore", message=r".*torch\.jit\.script.*deprecated", category=FutureWarning)
        import moduleconf
        import torch

        self._log = log or (lambda msg, level="info": None)
        manager = moduleconf.parseFromFile(str(conf))
        transkun_cls = manager["Model"].module.TransKun
        config = manager["Model"].config
        # weights_only: tensors and plain containers only (no arbitrary unpickling).
        checkpoint = torch.load(str(weights), map_location="cpu", weights_only=True)
        state = checkpoint["best_state_dict"] if "best_state_dict" in checkpoint else checkpoint["state_dict"]
        model = transkun_cls(conf=config)
        result = model.load_state_dict(state, strict=False)
        if result.missing_keys:
            self._log(f"Transkun: {len(result.missing_keys)} parameters missing from the checkpoint: "
                      f"{', '.join(result.missing_keys[:5])}", "warning")
        model.eval()
        # The backbone wraps every transformer layer in torch.utils.checkpoint (activation
        # checkpointing, a training-memory trick).  Without gradients it only adds overhead,
        # and in current PyTorch it imports torch._dynamo, which needs sympy (deliberately
        # absent from this environment, see pyproject.toml).  The outputs are identical.
        for module in model.modules():
            if hasattr(module, "useGradientCheckpoint"):
                module.useGradientCheckpoint = False
        self.model = model
        self.fs = int(model.fs)
        self.hop = int(model.hopSize)
        self.segment_s = float(model.segmentSizeInSecond)
        self.step_s = float(model.segmentHopSizeInSecond)
        self.device = "cpu"
        self.to(device)

    def to(self, device: str) -> None:
        self.model.to(device)
        self.device = device

    def segment_count(self, n_samples: int) -> int:
        """Number of segments ``TransKun.transcribe`` will process (mirrors its arithmetic)."""
        pad = math.ceil((self.segment_s - self.step_s) * self.fs)
        total = n_samples + 2 * pad
        step = math.ceil(self.step_s * self.fs / self.hop) * self.hop
        return max(1, math.ceil(total / step))

    def transcribe(self, audio: np.ndarray, progress: Callable[[float, str], None] | None = None) -> PianoResult:
        """``audio``: float32 [frames, channels] at ``self.fs``."""
        import torch

        n_segments = self.segment_count(audio.shape[0])
        done = [0]
        model = self.model
        original = model.transcribeFrames

        def counted(*args, **kwargs):
            out = original(*args, **kwargs)
            done[0] += 1
            if progress is not None:
                progress(done[0] / n_segments, f"Transkun on {self.device} (segment {done[0]}/{n_segments})")
            return out

        model.transcribeFrames = counted  # instance attribute shadows the bound method
        started = time.perf_counter()
        try:
            with torch.inference_mode():
                x = torch.from_numpy(np.ascontiguousarray(audio, dtype=np.float32)).to(self.device)
                events = model.transcribe(x, discardSecondHalf=False)
            if self.device == "mps":
                torch.mps.synchronize()
        finally:
            del model.transcribeFrames
        elapsed = time.perf_counter() - started

        notes: list[PianoNote] = []
        pedal: list[tuple[float, float]] = []
        for ev in events:
            start, end = float(ev.start), float(ev.end)
            if not (math.isfinite(start) and math.isfinite(end)) or end <= start:
                continue
            if ev.pitch > 0:
                notes.append(PianoNote(start, end, int(ev.pitch), int(min(max(int(ev.velocity), 1), 127))))
            elif ev.pitch == SUSTAIN_PEDAL:
                pedal.append((start, end))
        notes.sort(key=lambda n: (n.start, n.midi))
        pedal.sort()
        return PianoResult(notes=notes, pedal=pedal, device=self.device, segments=n_segments, seconds=elapsed)
