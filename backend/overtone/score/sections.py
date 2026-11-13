"""Sections: sections.json -> Section list (docs/spec.md §6 step 7).

Boundaries snap to the nearest bar line; sections are made contiguous and
cover every bar. Labels:

* tool labels that already name a function ("chorus", "verse") are used;
* otherwise sections are clustered (the segmenter's repeated labels, or else
  repeated chord sequences), and functional names are given only when the
  evidence supports them: a cluster that repeats with vocals is needed.
  The Chorus is the repeating vocal cluster with the most repetition of both
  music and lyrics (occurrences x how well each occurrence's lyrics match
  another occurrence's; without lyrics, the most repeated cluster). Other
  repeating vocal clusters are verse material (one that always leads into the
  chorus is the Pre-Chorus). A one-off vocal section is verse material before
  the second chorus and a Bridge after it (an Outro when it ends the song).
  Sections without vocals are Intro / Instrumental / Outro by position.
  Consecutive sections that end up with the same inferred name are one
  section (segmenters often cut a 16-bar verse or a double chorus in two);
  verses are numbered.
* without that evidence, clusters are lettered A, B, C in order of appearance
  (consecutive equal letters stay separate, so AABA forms remain visible).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from ..schema import Bar, ChordEvent, MelodyNote, Section, SectionsFile

_FUNCTIONAL = {
    "intro": "Intro", "verse": "Verse", "chorus": "Chorus", "refrain": "Chorus", "hook": "Chorus",
    "prechorus": "Pre-Chorus", "pre-chorus": "Pre-Chorus", "pre chorus": "Pre-Chorus", "build": "Pre-Chorus",
    "bridge": "Bridge", "outro": "Outro", "coda": "Outro", "ending": "Outro", "end": "Outro",
    "inst": "Instrumental", "instrumental": "Instrumental", "interlude": "Instrumental", "break": "Instrumental",
    "solo": "Solo", "breakdown": "Breakdown",
}
CHORD_SIMILARITY = 0.7
LYRIC_SIMILARITY = 0.45  # a chorus's occurrences must share this much vocabulary (Jaccard) ...
FIRST_SECTION_PENALTY = 0.8  # ... and a cluster that opens the singing is a less likely chorus
VOCAL_NOTES = 3  # a section is sung when it has this many melody notes ...
VOCAL_WORDS = 2  # ... or lyric words, at a density of at least
VOCAL_PER_BAR = 0.5  # one per two bars
INSTRUMENTAL_LABELS = ("Intro", "Outro", "Instrumental")


@dataclass
class _Sec:
    start_bar: int
    end_bar: int
    raw: str
    chords: list[str] = field(default_factory=list)  # simple chord per beat
    notes: int = 0
    words: set[str] = field(default_factory=set)
    word_count: int = 0
    cluster: int = -1

    @property
    def vocal(self) -> bool:
        bars = max(1, self.end_bar - self.start_bar)
        return ((self.notes >= VOCAL_NOTES and self.notes / bars >= VOCAL_PER_BAR)
                or (self.word_count >= VOCAL_WORDS and self.word_count / bars >= VOCAL_PER_BAR))


def snap_sections(sections_file: SectionsFile | None, bars: list[Bar]) -> list[_Sec]:
    if sections_file is None or not bars or not sections_file.sections:
        return []
    starts_s = [b.start_s for b in bars]
    marks: list[tuple[int, str]] = []
    for span in sorted(sections_file.sections, key=lambda s: s.start):
        b = min(range(len(bars)), key=lambda i: abs(starts_s[i] - span.start))
        if marks and b <= marks[-1][0]:
            if b == marks[-1][0]:  # the earlier section collapsed to nothing: the later wins
                marks[-1] = (b, span.label)
            continue
        marks.append((b, span.label))
    if not marks:
        return []
    marks[0] = (0, marks[0][1])
    out = []
    for i, (b, label) in enumerate(marks):
        end = marks[i + 1][0] if i + 1 < len(marks) else len(bars)
        if end > b:
            out.append(_Sec(b, end, label.strip()))
    return out


def _normalize_word(w: str) -> str:
    return re.sub(r"[^\w']", "", w.lower())


def _jaccard(a: set[str], b: set[str]) -> float:
    if not a and not b:
        return 0.0
    return len(a & b) / len(a | b)


def _has_chords(seq: list[str]) -> bool:
    return bool(seq) and sum(1 for x in seq if x != "-") >= 0.5 * len(seq)


def _chord_similarity(a: list[str], b: list[str]) -> float:
    """Share of beats with the same chord (aligned at the start); sections that are
    mostly without chords cannot be compared."""
    if not _has_chords(a) or not _has_chords(b):
        return 0.0
    n = min(len(a), len(b))
    same = sum(1 for x, y in zip(a[:n], b[:n]) if x == y and x != "-")
    return same / max(len(a), len(b))


def _letters(n: int) -> str:
    return chr(ord("A") + n) if n < 26 else f"{chr(ord('A') + n % 26)}{n // 26 + 1}"


def _lyric_repetition(secs: list[_Sec], idx: list[int]) -> float:
    """How well each occurrence's lyrics match *some* other occurrence (mean of the best
    Jaccard per occurrence). A chorus whose two halves alternate (C1 C2 C1 C2) still
    scores high; verses that share only filler words do not."""
    best = [max(_jaccard(secs[a].words, secs[b].words) for b in idx if b != a) for a in idx]
    return sum(best) / len(best)


def label_sections(secs: list[_Sec], have_vocals: bool, have_lyrics: bool) -> list[str]:
    """One label per section (verses numbered; nothing merged)."""
    return _number_verses(_labels(secs, have_vocals, have_lyrics)[0])


def _labels(secs: list[_Sec], have_vocals: bool, have_lyrics: bool) -> tuple[list[str], bool]:
    """Labels before verse numbering, and whether they are inferred functional names
    (consecutive equal inferred names may merge; tool names and letters never do)."""
    raw = [s.raw.lower().strip() for s in secs]
    functional = [_functional_name(r) for r in raw]
    if secs and sum(1 for f in functional if f) >= 0.5 * len(secs):
        return [f or s.raw.strip() or "Section" for f, s in zip(functional, secs)], False

    # Clusters: the segmenter's labels when they repeat, else repeated chord sequences.
    distinct = set(raw)
    if 2 <= len(distinct) < len(secs) and all(raw):
        ids: dict[str, int] = {}
        for s, r in zip(secs, raw):
            s.cluster = ids.setdefault(r, len(ids))
    else:
        reps: list[_Sec] = []
        for s in secs:
            for ci, rep in enumerate(reps):
                len_ok = 0.75 <= len(s.chords) / max(1, len(rep.chords)) <= 1.33
                if len_ok and s.chords and _chord_similarity(s.chords, rep.chords) >= CHORD_SIMILARITY:
                    s.cluster = ci
                    break
            else:
                s.cluster = len(reps)
                reps.append(s)

    letters = _letter_labels(secs)
    if not have_vocals:
        return letters, False
    by_cluster: dict[int, list[int]] = {}
    for i, s in enumerate(secs):
        if s.vocal:
            by_cluster.setdefault(s.cluster, []).append(i)
    repeated = {c: idx for c, idx in by_cluster.items() if len(idx) >= 2}
    if not repeated:
        return letters, False
    vocal_idx = [i for i, s in enumerate(secs) if s.vocal]
    first_vocal, last_vocal = vocal_idx[0], vocal_idx[-1]

    def opens(c: int) -> bool:
        return repeated[c][0] == first_vocal

    chorus: int | None = None
    if have_lyrics:
        sims = {c: _lyric_repetition(secs, repeated[c]) for c in repeated}
        cands = [c for c in repeated if sims[c] >= LYRIC_SIMILARITY]
        if cands:
            # Choruses repeat most, words and music: a verse whose lyrics come back once
            # (a da capo verse) must not beat a chorus heard four times.
            chorus = max(cands, key=lambda c: (
                sims[c] * len(repeated[c]) * (FIRST_SECTION_PENALTY if opens(c) else 1.0), repeated[c][-1]))
    if chorus is None:
        # No lyric evidence: the most repeated sung cluster, preferring one that does not open the singing.
        chorus = max(repeated, key=lambda c: (len(repeated[c]), not opens(c), repeated[c][0]))
    others = [c for c in repeated if c != chorus]
    verse = min(others, key=lambda c: repeated[c][0]) if others else None
    pre: int | None = None
    for c in others:
        if c == verse:
            continue
        if all(i + 1 < len(secs) and secs[i + 1].cluster == chorus for i in repeated[c]):
            pre = c
            break

    second_chorus = repeated[chorus][1]
    labels: list[str] = []
    for i, s in enumerate(secs):
        if not s.vocal:
            labels.append("Intro" if i < first_vocal else "Outro" if i > last_vocal else "Instrumental")
        elif s.cluster == chorus:
            labels.append("Chorus")
        elif s.cluster == pre:
            labels.append("Pre-Chorus")
        elif s.cluster in repeated or i < second_chorus:
            # Sung material that repeats, or that leads into the first two choruses
            # (verse 2 often gets new segment labels), is verse material.
            labels.append("Verse")
        elif i == last_vocal and i == len(secs) - 1:
            labels.append("Outro")
        else:
            labels.append("Bridge")  # a one-off sung section after the second chorus
    return labels, True


def _functional_name(raw: str) -> str | None:
    key = re.sub(r"[\s_]*\d+$", "", raw).strip()
    return _FUNCTIONAL.get(key) or _FUNCTIONAL.get(key.replace("_", " ").replace("-", ""))


def _letter_labels(secs: list[_Sec]) -> list[str]:
    order: dict[int, int] = {}
    for s in secs:
        order.setdefault(s.cluster, len(order))
    return [_letters(order[s.cluster]) for s in secs]


def _number_verses(labels: list[str]) -> list[str]:
    n = sum(1 for lb in labels if lb == "Verse")
    if n < 2:
        return labels
    out, k = [], 0
    for lb in labels:
        if lb == "Verse":
            k += 1
            out.append(f"Verse {k}")
        else:
            out.append(lb)
    return out


def build_sections(secs: list[_Sec], bars: list[Bar], chords: list[ChordEvent],
                   melody: list[MelodyNote], word_ticks: list[tuple[int, str]], beat_ticks: int,
                   have_lyrics: bool) -> list[Section]:
    """Label snapped sections (from :func:`snap_sections`) and return them."""
    if not secs:
        return []
    for s in secs:
        t0 = bars[s.start_bar].tick
        t1 = bars[s.end_bar - 1].tick + bars[s.end_bar - 1].ticks
        for t in range(t0, t1, beat_ticks):
            ch = next((c for c in chords if c.tick <= t < c.tick + c.dur), None)
            s.chords.append(ch.simple if ch else "-")
        s.notes = sum(1 for n in melody if t0 <= n.tick < t1)
        ws = [w for tk, w in word_ticks if t0 <= tk < t1]
        s.word_count = len(ws)
        s.words = {_normalize_word(w) for w in ws} - {""}
    labels, inferred = _labels(secs, have_vocals=bool(melody) or bool(word_ticks), have_lyrics=have_lyrics)

    # Merge consecutive sections with the same name: always Intro + Intro and the like;
    # any inferred name (a verse cut in two halves, a double chorus); never letters or
    # names the segmenter gave (two consecutive tool "verse" sections are two verses).
    merged: list[tuple[int, int, str]] = []
    for s, lb in zip(secs, labels):
        if merged and merged[-1][2] == lb and (inferred or lb in INSTRUMENTAL_LABELS):
            merged[-1] = (merged[-1][0], s.end_bar, lb)
        else:
            merged.append((s.start_bar, s.end_bar, lb))
    numbered = _number_verses([lb for _, _, lb in merged])
    return [Section(label=lb, start_bar=a, end_bar=b, start_s=bars[a].start_s, end_s=bars[b - 1].end_s)
            for (a, b, _), lb in zip(merged, numbered)]
