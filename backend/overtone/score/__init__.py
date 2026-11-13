"""Score builder: turns raw tool outputs into the smart lead sheet (docs/spec.md §6).

Public interface (stable; the job runner and API depend on it):

    build_score(song_dir: Path, song: Song) -> Score
    to_midi(score: Score) -> bytes
    to_musicxml(score: Score) -> str
    to_chordpro(score: Score) -> str
"""

from .builder import build_score
from .exports import to_chordpro, to_midi, to_musicxml

__all__ = ["build_score", "to_midi", "to_musicxml", "to_chordpro"]
