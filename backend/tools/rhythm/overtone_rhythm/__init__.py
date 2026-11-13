"""Overtone ML tool "rhythm": beats, downbeats and song sections.

Commands (docs/spec.md §3.2-3.3)::

    python -m overtone_rhythm setup    --out DIR [--quality best|fast]
    python -m overtone_rhythm beats    --out DIR --input audio.wav
    python -m overtone_rhythm sections --out DIR --input audio.wav --beats beats.json

``beats`` runs Beat This! (CPJKU, MIT code and weights) and writes ``beats.json``;
``sections`` segments the song with Laplacian spectral clustering (McFee & Ellis 2014)
over beat-synchronous chroma and MFCC, snapped to downbeats, and writes ``sections.json``.
"""

__version__ = "0.1.0"
TOOL_NAME = "rhythm"
