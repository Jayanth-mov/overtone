"""Vocal activity from the separated vocals stem's energy.

Whisper invents text for music and silence ("Thank you for watching", loops of the last
line).  The vocals stem tells us where someone is actually singing: its level is high there
and near the floor elsewhere (separation leaves only quiet bleed).  The lyrics command
transcribes only those regions, silences everything else, and later checks every word
against this activity.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .audio import frame_rms_db

HOP_S = 0.02
WIN_S = 0.04


@dataclass
class VadConfig:
    rel_db: float = 35.0  # active when louder than (singing level - rel_db) ...
    abs_db: float = -55.0  # ... and louder than this absolute level
    level_percentile: float = 95.0  # singing level = this percentile of the frames above abs_db
    min_singing_db: float = -50.0  # a stem whose singing level is below this holds only bleed
    close_gap_s: float = 0.3  # fill inactive gaps shorter than this
    min_active_s: float = 0.12  # drop active blips shorter than this
    pad_s: float = 0.3  # extend regions by this much on both sides (consonants, reverb)
    merge_gap_s: float = 1.0  # regions closer than this become one


@dataclass
class Activity:
    hop_s: float
    level_db: np.ndarray  # frame level, dBFS
    active: np.ndarray  # bool per frame, before padding
    threshold_db: float
    singing_db: float | None  # None when the stem is silent

    def coverage(self, start: float, end: float, margin: float = 0.0) -> float:
        """Fraction of [start - margin, end + margin] that is active."""
        a = max(0, int(np.floor((start - margin) / self.hop_s)))
        b = min(len(self.active), int(np.ceil((end + margin) / self.hop_s)))
        if b <= a:
            return 0.0
        return float(self.active[a:b].mean())

    def level(self, start: float, end: float) -> float:
        a = max(0, int(np.floor(start / self.hop_s)))
        b = min(len(self.level_db), int(np.ceil(end / self.hop_s)))
        if b <= a:
            return -120.0
        return float(np.max(self.level_db[a:b]))


def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    if mask.size == 0:
        return []
    d = np.diff(np.concatenate(([0], mask.astype(np.int8), [0])))
    return list(zip(np.flatnonzero(d == 1).tolist(), np.flatnonzero(d == -1).tolist()))


def detect(samples: np.ndarray, sample_rate: int, cfg: VadConfig | None = None) -> Activity:
    cfg = cfg or VadConfig()
    level = frame_rms_db(samples, sample_rate, HOP_S, WIN_S)
    loud = level[level > cfg.abs_db]
    if loud.size < max(3, int(0.2 / HOP_S)):
        return Activity(HOP_S, level, np.zeros(len(level), dtype=bool), cfg.abs_db, None)
    singing = float(np.percentile(loud, cfg.level_percentile))
    if singing < cfg.min_singing_db:  # only separation bleed: an instrumental song
        return Activity(HOP_S, level, np.zeros(len(level), dtype=bool), cfg.abs_db, None)
    threshold = max(cfg.abs_db, singing - cfg.rel_db)
    active = level >= threshold
    # close short gaps, then drop blips
    gap = int(round(cfg.close_gap_s / HOP_S))
    runs = _runs(active)
    for (_, b0), (a1, _) in zip(runs, runs[1:]):
        if a1 - b0 <= gap:
            active[b0:a1] = True
    blip = int(round(cfg.min_active_s / HOP_S))
    for a, b in _runs(active):
        if b - a < blip:
            active[a:b] = False
    return Activity(HOP_S, level, active, threshold, singing)


def regions(act: Activity, duration_s: float, cfg: VadConfig | None = None) -> list[tuple[float, float]]:
    """Padded, merged [start, end) spans (seconds) where someone sings."""
    cfg = cfg or VadConfig()
    spans: list[list[float]] = []
    for a, b in _runs(act.active):
        start = max(0.0, a * act.hop_s - cfg.pad_s)
        end = min(duration_s, b * act.hop_s + cfg.pad_s)
        if spans and start - spans[-1][1] < cfg.merge_gap_s:
            spans[-1][1] = max(spans[-1][1], end)
        else:
            spans.append([start, end])
    return [(s, e) for s, e in spans if e > s]


@dataclass
class Chunk:
    start: float  # seconds in the song
    end: float
    spans: list[tuple[float, float]]  # the vocal regions inside, song seconds


def pack(spans: list[tuple[float, float]], max_len_s: float = 28.0) -> list[Chunk]:
    """Group consecutive regions into chunks of at most ``max_len_s`` (one Whisper window).

    A region longer than that becomes a chunk of its own (Whisper then walks through it in
    windows itself).
    """
    chunks: list[Chunk] = []
    for s, e in spans:
        if chunks and e - chunks[-1].start <= max_len_s:
            chunks[-1].end = e
            chunks[-1].spans.append((s, e))
        else:
            chunks.append(Chunk(s, e, [(s, e)]))
    return chunks


def render_chunk(samples: np.ndarray, sample_rate: int, chunk: Chunk, fade_s: float = 0.03) -> np.ndarray:
    """The chunk's audio with everything outside its vocal regions silenced (short fades)."""
    a = int(round(chunk.start * sample_rate))
    b = min(len(samples), int(round(chunk.end * sample_rate)))
    out = np.zeros(max(0, b - a), dtype=np.float32)
    fade = max(1, int(round(fade_s * sample_rate)))
    for s, e in chunk.spans:
        i = max(a, int(round(s * sample_rate)))
        j = min(b, int(round(e * sample_rate)))
        if j <= i:
            continue
        seg = samples[i:j].astype(np.float32, copy=True)
        f = min(fade, len(seg) // 2)
        if f > 0:
            ramp = np.linspace(0.0, 1.0, f, dtype=np.float32)
            seg[:f] *= ramp
            seg[-f:] *= ramp[::-1]
        out[i - a:j - a] = seg
    return out
