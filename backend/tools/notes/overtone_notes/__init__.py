"""Overtone ML tool ``notes``: instrument note transcription (docs/spec.md §3.2-3.3).

* piano: Transkun v2 (notes with velocity + sustain-pedal spans), PyTorch on MPS or CPU.
* guitar / bass / other: Spotify Basic Pitch (ICASSP-2022 model, ONNX Runtime on CPU) with
  part-specific thresholds, frequency ranges and clean-up (the bass is made monophonic).
"""

__version__ = "0.1.0"
