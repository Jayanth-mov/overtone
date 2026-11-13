"""Lyrics: lyrics.json -> LyricLine list + syllables on melody notes (docs/spec.md §6 step 5).

* **Lines.** Words keep their transcription segment as a line unless a long
  pause, sentence punctuation, a section boundary or a length cap splits it;
  tiny segments are joined to their neighbour. A line's text joins its words
  with spaces, except in languages written without them (Chinese, Japanese,
  Thai...), where only the spaces of the transcription itself are kept.
* **Timing calibration.** ASR word times are often late or early by a roughly
  constant amount; the median distance from word starts to their nearest note
  onsets is removed before aligning.
* **One pitch, several words.** When two or more words start inside one melody
  note (syllables sung on one pitch with no voicing gap), the note is split at
  the later words' starts, as long as every piece lasts at least a 16th.
* **Word -> note alignment.** A monotonic dynamic-programming alignment: each
  word takes a contiguous run of melody notes (possibly none), each note goes
  to at most one word, and the cost is how far the run's first onset is from
  the word's start plus how far later notes run past the word's end. Notes can
  stay unassigned (humming, backing vocals) and words can stay without notes
  (missed by the melody tracker), each at a fixed cost. This is robust to the
  ±0.1-0.3 s word-timing errors typical of ASR on singing.
* **Syllables.** A word over several notes is split with pyphen (and a
  vowel-group fallback when pyphen under-splits); syllables before the last
  carry a trailing "-", notes beyond the last syllable carry "_" (melisma).
* **Edits.** ``lyric_edits`` replace the syllable on a note; the affected words
  and lines are rebuilt from the edited syllables.
"""

from __future__ import annotations

import bisect
import math
import re
from dataclasses import dataclass, field

import numpy as np

from ..schema import LyricEdit, LyricLine, LyricsFile, LyricWord, MelodyNote
from .quantize import SIXTEENTH, Quantizer
from .timemap import TimeMap

try:  # pyphen ships with the backend env; degrade to the heuristic if it is missing.
    import pyphen
except ImportError:  # pragma: no cover
    pyphen = None

# Line grouping
LINE_GAP_S = 0.8  # a pause this long (or 1.5 beats) starts a new line
MAX_LINE_WORDS = 12  # longer lines are split where the phrase breaks best
MIN_SPLIT_WORDS = 3  # neither half of a split line is shorter than this
CLAUSE_BREAK_BONUS = 0.6  # a comma/colon/semicolon is worth this many seconds of pause when splitting
SHORT_SEGMENT_WORDS = 2
JOIN_GAP_S = 0.35
PICKUP_BEATS = 2.0  # words starting this close before a section, flowing into it, are its pickup ...
PICKUP_WORDS = 4  # ... at most this many of them ...
PHRASE_GAP_S = 0.3  # ... and only when they start a phrase (after a pause or a new segment)
# Alignment costs (seconds-equivalent)
ONSET_SLACK_S = 0.05
FIRST_NOTE_BAND_S = 1.0
CONTINUATION_BAND_S = 1.0
CONTINUATION_SLACK_S = 0.1
SKIP_NOTE_COST = 0.35
EMPTY_WORD_COST = 0.6
CALIBRATION_WINDOW_S = 0.5  # only words this close to a note onset vote on the offset
CALIBRATION_MIN_WORDS = 5
# Splitting a note at word starts
MIN_SPLIT_TICKS = SIXTEENTH  # every piece of a split note lasts at least a 16th
SPLIT_TAIL_S = 0.15  # a word starting this close to a note's end most likely belongs to the next note
# Whisper codes of languages written without spaces between words
SPACELESS_LANGUAGES = frozenset({"zh", "yue", "ja", "th", "lo", "my", "km", "bo"})

_VOWELS = set("aeiouàáâãäåæèéêëìíîïòóôõöøùúûüœāēīōū")
_ONSET_CLUSTERS = {"bl", "br", "cl", "cr", "dr", "fl", "fr", "gl", "gr", "pl", "pr", "tr", "sc", "sk", "sl",
                   "sm", "sn", "sp", "st", "sw", "tw", "qu", "ch", "sh", "th", "ph", "wh", "wr", "kn"}
_CODA_DIGRAPHS = ("ck", "ng")
# Vowel pairs that are two syllables (Ma-ri-a, ra-di-o, ac-tu-al), not one diphthong.
_HIATUS = {"ia", "io", "iu", "eo", "ua", "uo", "ao", "iy"}
# Suffixes after which a lone "e" is silent: late-ly, state-ment, care-ful, home-less.
_SILENT_E_SUFFIXES = ("ly", "ment", "ful", "ness", "less")
_EDGE_PUNCT = re.compile(r"^([^\w']*)(.*?)([^\w']*)$", re.UNICODE)


# --------------------------------------------------------------------------- #
# Syllabification
# --------------------------------------------------------------------------- #


def _is_vowel(s: str, i: int) -> bool:
    ch = s[i]
    if ch in _VOWELS:
        return True
    if ch == "y":  # a vowel unless it starts the word or a syllable before a vowel
        return i > 0 and not (i + 1 < len(s) and s[i + 1] in _VOWELS)
    return False


def _has_vowel(piece: str) -> bool:
    s = piece.lower()
    return any(_is_vowel(s, i) for i in range(len(s)))


def heuristic_syllables(core: str) -> list[str]:
    """Vowel-group syllabification for Latin-script words (fallback for pyphen)."""
    s = core.lower()
    n = len(s)
    flags = [_is_vowel(s, i) for i in range(n)]
    groups: list[tuple[int, int]] = []
    i = 0
    while i < n:
        if flags[i]:
            j = i + 1
            while j < n and flags[j] and s[j - 1:j + 1] not in _HIATUS:
                j += 1
            groups.append((i, j))
            i = j
        else:
            i += 1
    # Silent final "e" ("grace", "love"), but not the "-le" syllable ("lit-tle").
    if len(groups) > 1 and groups[-1] == (n - 1, n) and s[-1] == "e" and n >= 3 \
            and not (s[-2] == "l" and not flags[n - 3]):
        groups.pop()
    # Silent "e" in "-es"/"-ed" endings (loves, hoped), except kiss-es, want-ed.
    if len(groups) > 1 and groups[-1] == (n - 2, n - 1) and s[-2] == "e" and n >= 4:
        before = s[:-2]
        if (s[-1] == "d" and before[-1] not in "td") or (
                s[-1] == "s" and before[-1] not in "sxzcg" and not before.endswith(("ch", "sh"))):
            groups.pop()
    # Silent "e" before a suffix (late-ly, state-ment): a lone "e" after one consonant.
    silent = {g[0] for g in groups
              if g[1] - g[0] == 1 and s[g[0]] == "e" and g[0] >= 2 and not flags[g[0] - 1] and flags[g[0] - 2]
              and g != groups[0] and s[g[1]:].startswith(_SILENT_E_SUFFIXES)}
    groups = [g for g in groups if g[0] not in silent]
    if len(groups) <= 1:
        return [core]
    cuts = []
    for (_, g_end), (h_start, _) in zip(groups, groups[1:]):
        cons = s[g_end:h_start]
        mute = [i for i in silent if g_end <= i < h_start]
        if mute:
            cut = mute[0] + 1  # the silent "e" closes the first syllable: late|ly
        elif len(cons) == 0:
            cut = h_start  # hiatus: split between the vowels
        elif len(cons) == 1:
            cut = g_end  # V-CV
        elif cons[:2] in _CODA_DIGRAPHS:
            cut = g_end + 2  # sing-ing, pack-ing
        elif cons[-2:] in _ONSET_CLUSTERS and (len(cons) == 2 or cons[-3:-2] in "nmlr"):
            cut = h_start - 2  # a-pron, ze-bra, chil-dren
        else:
            cut = g_end + 1  # VC-CV
        cuts.append(cut)
    bounds = [0, *cuts, n]
    return [core[a:b] for a, b in zip(bounds, bounds[1:]) if b > a]


def _merge_vowelless(parts: list[str]) -> list[str]:
    out: list[str] = []
    for p in parts:
        if out and (not _has_vowel(p) or not _has_vowel(out[-1])):
            out[-1] += p
        else:
            out.append(p)
    return out


def _merge_down(parts: list[str], n: int) -> list[str]:
    parts = list(parts)
    while len(parts) > max(1, n):
        i = min(range(len(parts) - 1), key=lambda k: (len(parts[k]) + len(parts[k + 1]), -k))
        parts[i:i + 2] = [parts[i] + parts[i + 1]]
    return parts


class Syllabifier:
    def __init__(self, language: str | None):
        self._dic = None
        if pyphen is not None:
            lang = (language or "en").replace("-", "_")
            if lang.lower() in ("en", "english"):
                lang = "en_US"
            found = pyphen.language_fallback(lang)
            if found:
                self._dic = pyphen.Pyphen(lang=found, left=1, right=2)

    def pieces(self, core: str) -> list[str]:
        if len(core) <= 2:
            return [core]
        parts = [core]
        if self._dic is not None:
            parts = [p for p in self._dic.inserted(core, hyphen="\x00").split("\x00") if p]
        parts = _merge_vowelless(parts)
        return parts

    def _component(self, core: str) -> list[str]:
        parts = self.pieces(core)
        if len(parts) == 1:
            alt = _merge_vowelless(heuristic_syllables(core))
            if len(alt) > 1:
                parts = alt
        return parts

    def syllables(self, word: str, n_notes: int) -> list[str]:
        """Split ``word`` into at most ``n_notes`` syllables, punctuation kept on the ends.

        pyphen's hyphenation points are trusted when it splits the word at all;
        the vowel-group heuristic only fills in words pyphen leaves whole
        ("tonight", "melody") and is used when pyphen is unavailable.
        Hyphenated words ("oh-oh-oh", "well-known") split at their hyphens first and
        each part is syllabified on its own; a syllable that ends a part keeps the
        word's hyphen ("well-", "known"), so callers must not add a second one.
        """
        m = _EDGE_PUNCT.match(word)
        lead, core, trail = (m.group(1), m.group(2), m.group(3)) if m else ("", word, "")
        if not core or n_notes <= 1:
            return [word]
        components = [c for c in re.split(r"-+", core) if c]
        if not components:
            return [word]
        parts: list[str] = []
        for k, comp in enumerate(components):
            pieces = self._component(comp)
            if k + 1 < len(components):
                pieces[-1] += "-"  # the word's own hyphen
            parts += pieces
        parts = _merge_down(parts, n_notes)
        parts[0] = lead + parts[0]
        parts[-1] = parts[-1] + trail
        return parts


# --------------------------------------------------------------------------- #
# Words and lines
# --------------------------------------------------------------------------- #


def is_spaceless(language: str | None) -> bool:
    """Whether ``language`` (a Whisper code, maybe with a region: "zh-TW") is written without word spaces."""
    if not language:
        return False
    return language.replace("_", "-").split("-")[0].lower() in SPACELESS_LANGUAGES


def space_flags(text: str, tokens: list[str], missing: bool) -> list[bool]:
    """Whether a space precedes each of ``tokens`` (in order) in ``text``; ``missing`` for one not found."""
    flags: list[bool] = []
    pos = 0
    for tok in tokens:
        i = text.find(tok, pos) if tok else -1
        if i < 0:
            flags.append(missing)
            continue
        flags.append(i > 0 and text[i - 1].isspace())
        pos = i + len(tok)
    return flags


def _latin_gap(prev: str, nxt: str) -> bool:
    """Two Latin-script words meet ("I" + "love"): they need a space even in a spaceless line."""
    return prev.isascii() and nxt.isascii() and nxt.isalnum() and prev not in "([{\"'"


def join_words(texts: list[str], spaces: list[bool], spaceless: bool) -> str:
    """A lyric line's text.  Words are joined with spaces; in a language written without them only
    where the transcription had one (``spaces``) or between two Latin-script words."""
    if not spaceless:
        return " ".join(texts)
    out: list[str] = []
    for text, space in zip(texts, spaces):
        if out and (space or _latin_gap(out[-1][-1], text[:1])):
            out.append(" ")
        out.append(text)
    return "".join(out)


@dataclass
class _Word:
    text: str
    start: float
    end: float
    confidence: float
    segment: int
    notes: list[int] = field(default_factory=list)
    index: int = -1  # position in the song's word list
    space: bool = True  # a space precedes it in its segment's text (always, in spaced languages)


def extract_words(lyrics: LyricsFile | None) -> list[_Word]:
    if lyrics is None:
        return []
    spaceless = is_spaceless(lyrics.language)
    words: list[_Word] = []
    for si, seg in enumerate(lyrics.segments):
        seg_words = [s for s in seg.words if s.text.strip() and math.isfinite(s.start) and math.isfinite(s.end)]
        if seg_words:
            texts = [span.text.strip() for span in seg_words]
            # The tool sends words without their leading space; the segment text is spaced as written.
            spaces = space_flags(seg.text, texts, missing=False) if spaceless else [True] * len(texts)
            for span, text, space in zip(seg_words, texts, spaces):
                end = max(span.end, span.start)
                words.append(_Word(text, span.start, end, min(max(span.confidence, 0.0), 1.0), si, space=space))
        elif seg.text.strip() and seg.end > seg.start:
            # No word timing: spread the segment's words over it by length.
            tokens = seg.text.split()
            weights = np.array([len(t) + 1 for t in tokens], dtype=float)
            edges = seg.start + (seg.end - seg.start) * np.concatenate([[0], np.cumsum(weights)]) / weights.sum()
            for token, a, b in zip(tokens, edges, edges[1:]):
                words.append(_Word(token, float(a), float(b), 0.3, si))
    words.sort(key=lambda x: (x.start, x.segment))
    for i, word in enumerate(words):
        word.index = i
    return words


def _phrase_break(a: _Word, b: _Word | None) -> bool:
    """A phrase ends between ``a`` and the next word ``b``: a new transcription
    segment (ASR segments abut, so a zero gap does not mean one phrase) or a pause."""
    return b is None or b.segment != a.segment or b.start - a.end >= PHRASE_GAP_S


def word_sections(words: list[_Word], tm: TimeMap, section_starts_s: list[float]) -> list[int]:
    """Section index of each word (words sorted by start), so lyric lines split at
    section starts only where the phrase does.

    A word up to a quarter beat early belongs to the next section (timing noise).
    A phrase that crosses a section's first bar line goes to one side:
    * a *pickup*, up to ``PICKUP_WORDS`` words starting a phrase within
      ``PICKUP_BEATS`` before the bar line and flowing into the new section
      ("There's | something that lives inside me"), joins the new section;
    * an *overhang*, the last few words of a phrase landing within ``PICKUP_BEATS``
      after the bar line ("A game I don't wanna | play"), stays with the old one.
    """
    if not section_starts_s:
        return [0] * len(words)

    def beat_s(t: float) -> float:
        return tm.seconds_per_tick(t) * tm.beat_ticks

    n = len(words)
    sec = [bisect.bisect_right(section_starts_s, w.start + 0.25 * beat_s(w.start)) for w in words]
    for i in range(1, n):  # pickups: walk back from the section's first word to the phrase start
        if sec[i] <= sec[i - 1]:
            continue
        boundary = section_starts_s[sec[i] - 1]
        run: list[int] = []
        for j in range(i - 1, max(-1, i - 1 - PICKUP_WORDS), -1):
            if boundary - words[j].start > PICKUP_BEATS * beat_s(boundary) or _phrase_break(words[j], words[j + 1]):
                break
            run.append(j)
            if j == 0 or _phrase_break(words[j - 1], words[j]):  # the phrase starts here
                for k in run:
                    sec[k] = sec[i]
                break
    for i in range(1, n):  # overhangs: walk on from the section's first word to the phrase end
        if sec[i] <= sec[i - 1]:
            continue
        boundary = section_starts_s[sec[i] - 1]
        run = []
        for j in range(i, min(n, i + PICKUP_WORDS)):
            if (sec[j] != sec[i] or words[j].start - boundary > PICKUP_BEATS * beat_s(boundary)
                    or _phrase_break(words[j - 1], words[j])):
                break
            run.append(j)
            if _phrase_break(words[j], words[j + 1] if j + 1 < n else None):  # the phrase ends here
                for k in run:
                    sec[k] = sec[i - 1]
                break
    return sec


def _split_long(line: list[_Word]) -> list[list[_Word]]:
    """Split a line longer than ``MAX_LINE_WORDS`` where the phrase breaks best: after a
    comma/colon/semicolon or at the longest pause, near the middle (recursively)."""
    n = len(line)
    if n <= MAX_LINE_WORDS:
        return [line]
    best_k, best_score = n // 2, -math.inf
    for k in range(MIN_SPLIT_WORDS, n - MIN_SPLIT_WORDS + 1):  # split before line[k]
        a, b = line[k - 1], line[k]
        score = -abs(k - n / 2) / n + min(max(b.start - a.end, 0.0), 1.0)
        if a.text[-1:] in ",;:" or a.text.endswith(("—", "–")):
            score += CLAUSE_BREAK_BONUS
        if score > best_score:
            best_k, best_score = k, score
    return _split_long(line[:best_k]) + _split_long(line[best_k:])


def group_lines(words: list[_Word], tm: TimeMap, section_starts_s: list[float]) -> list[list[_Word]]:
    seg_size: dict[int, int] = {}
    for w in words:
        seg_size[w.segment] = seg_size.get(w.segment, 0) + 1
    sec = word_sections(words, tm, section_starts_s)

    lines: list[list[_Word]] = []
    cur: list[_Word] = []
    cur_sec = 0
    for i, w in enumerate(words):
        if cur:
            last = cur[-1]
            gap = w.start - last.end
            beat_s = tm.seconds_per_tick(last.end) * tm.beat_ticks
            new_line = (
                gap > max(LINE_GAP_S, 1.5 * beat_s)
                or (last.text[-1:] in ".!?;" and len(cur) >= 3)
                or sec[i] != cur_sec
            )
            if not new_line and w.segment != last.segment:
                joinable = (gap < JOIN_GAP_S
                            and (len(cur) <= SHORT_SEGMENT_WORDS or seg_size[w.segment] <= SHORT_SEGMENT_WORDS)
                            and len(cur) + seg_size[w.segment] <= MAX_LINE_WORDS - 2)
                new_line = not joinable
            if new_line:
                lines.append(cur)
                cur = []
        if not cur:
            cur_sec = sec[i]
        cur.append(w)
    if cur:
        lines.append(cur)
    return [part for ln in lines for part in _split_long(ln)]


# --------------------------------------------------------------------------- #
# Alignment
# --------------------------------------------------------------------------- #


def timing_offset(words: list[_Word], notes: list[MelodyNote]) -> float:
    """Median (word start - nearest note onset): the ASR's systematic timing error."""
    starts = [n.start_s for n in notes]
    diffs = []
    for w in words:
        i = bisect.bisect_left(starts, w.start)
        near = [starts[j] for j in (i - 1, i) if 0 <= j < len(starts)]
        if near:
            d = min((w.start - x for x in near), key=abs)
            if abs(d) <= CALIBRATION_WINDOW_S:
                diffs.append(d)
    if len(diffs) < CALIBRATION_MIN_WORDS:
        return 0.0
    return float(np.median(diffs))


def split_notes_at_words(melody: list[MelodyNote], words: list[_Word], offset: float, tm: TimeMap,
                         quant: Quantizer) -> tuple[list[MelodyNote], int]:
    """Split each melody note in which two or more words start, at the later words' starts.

    The melody tracker hears syllables sung on one pitch without a break as one note; the words
    say where the syllables begin.  A word counts when it starts (on the note clock: minus the ASR
    ``offset``) between the note's onset (less :data:`ONSET_SLACK_S`) and :data:`SPLIT_TAIL_S`
    before its end; later words split the note at their start snapped to the melody's grid, and
    only where both sides keep at least :data:`MIN_SPLIT_TICKS`.  Returns the new note list and the
    number of notes split.
    """
    starts = sorted(w.start - offset for w in words)
    out: list[MelodyNote] = []
    split = 0
    for note in melody:
        lo = bisect.bisect_left(starts, note.start_s - ONSET_SLACK_S)
        hi = bisect.bisect_left(starts, note.end_s - SPLIT_TAIL_S)
        inside = starts[lo:hi]
        if len(inside) < 2:
            out.append(note)
            continue
        end_tick = note.tick + note.dur
        cuts: list[tuple[int, float]] = []
        prev = note.tick
        for s in inside[1:]:
            tick = quant.snap(tm.seconds_to_tick(s))
            if tick - prev >= MIN_SPLIT_TICKS and end_tick - tick >= MIN_SPLIT_TICKS and s > note.start_s:
                cuts.append((tick, s))
                prev = tick
        if not cuts:
            out.append(note)
            continue
        bounds = [(note.tick, note.start_s), *cuts, (end_tick, note.end_s)]
        for (t0, s0), (t1, s1) in zip(bounds, bounds[1:]):
            out.append(note.model_copy(update={"tick": t0, "dur": t1 - t0, "start_s": round(s0, 6),
                                               "end_s": round(s1, 6)}))
        split += 1
    return out, split


def align_words_to_notes(words: list[_Word], notes: list[MelodyNote],
                         offset: float | None = None) -> list[list[int]]:
    """Monotonic alignment; returns, per word, the indices of its notes. ``offset`` is
    the ASR's timing error (measured with :func:`timing_offset` when not given)."""
    k, m = len(words), len(notes)
    result: list[list[int]] = [[] for _ in range(k)]
    if k == 0 or m == 0:
        return result
    if offset is None:
        offset = timing_offset(words, notes)
    starts = [n.start_s + offset for n in notes]  # note onsets on the ASR's clock
    inf = math.inf
    dp = np.full((k + 1, m + 1), inf)
    dp[0, 0] = 0.0
    back = np.zeros((k + 1, m + 1), dtype=np.int32)  # start note of each word's run
    skipped = np.zeros((k + 1, m + 1), dtype=bool)
    idx = np.arange(m + 1)
    for j in range(k + 1):
        row = dp[j]
        # Skipping notes (left to right): row[i] = min(row[i], row[i-1] + SKIP).
        relaxed = np.minimum.accumulate(row - idx * SKIP_NOTE_COST) + idx * SKIP_NOTE_COST
        skipped[j] = relaxed < row - 1e-12
        dp[j] = np.minimum(row, relaxed)
        if j == k:
            break
        w = words[j]
        # The word gets no notes.
        cand = dp[j] + EMPTY_WORD_COST
        better = cand < dp[j + 1]
        dp[j + 1, better] = cand[better]
        back[j + 1, better] = idx[better]
        # The word gets notes i..e-1.
        lo = bisect.bisect_left(starts, w.start - FIRST_NOTE_BAND_S)
        hi = bisect.bisect_right(starts, w.start + FIRST_NOTE_BAND_S)
        for i in range(lo, hi):
            base = dp[j, i]
            if base == inf:
                continue
            cost = base + max(0.0, abs(starts[i] - w.start) - ONSET_SLACK_S)
            e = i + 1
            while True:
                if cost < dp[j + 1, e]:
                    dp[j + 1, e] = cost
                    back[j + 1, e] = i
                if e >= m or starts[e] >= w.end + CONTINUATION_BAND_S:
                    break
                cost += 2.0 * max(0.0, starts[e] - (w.end + CONTINUATION_SLACK_S))
                e += 1
    j, i = k, m
    while j > 0:
        if skipped[j, i]:
            i -= 1
            continue
        start = int(back[j, i])
        result[j - 1] = list(range(start, i))
        i = start
        j -= 1
    return result


# --------------------------------------------------------------------------- #
# Build
# --------------------------------------------------------------------------- #


def _split_lyric(lyric: str) -> tuple[str, bool]:
    """'beau-' -> ('beau', True); 'ful' -> ('ful', False)."""
    if len(lyric) > 1 and lyric.endswith("-"):
        return lyric[:-1], True
    return lyric, False


def words_from_syllables(lyrics: list[tuple[int, str | None]]) -> list[tuple[str, list[int]]]:
    """Rebuild words from (note index, lyric) pairs: "-" joins syllables, "_" holds."""
    words: list[tuple[str, list[int]]] = []
    open_word = False
    for i, lyr in lyrics:
        if lyr is None or not lyr.strip():
            continue
        lyr = lyr.strip()
        if lyr == "_":
            if words:
                words[-1][1].append(i)
            continue
        text, cont = _split_lyric(lyr)
        if open_word and words:
            words[-1] = (words[-1][0] + text, words[-1][1] + [i])
        else:
            words.append((text, [i]))
        open_word = cont
    return words


@dataclass
class LyricsResult:
    lines: list[LyricLine]
    warnings: list[str]
    matched_words: int = 0
    total_words: int = 0
    split_notes: int = 0  # melody notes split where several words start in them


def build_lyrics(lyrics: LyricsFile | None, melody: list[MelodyNote], tm: TimeMap, quant: Quantizer,
                 section_starts_s: list[float], edits: list[LyricEdit] | None = None) -> LyricsResult:
    """Fill ``melody[i].lyric`` in place and return the lyric lines.

    ``melody`` is also updated in place where notes are split at word starts
    (:func:`split_notes_at_words`), so the caller's list is the final melody."""
    warnings: list[str] = []
    words = extract_words(lyrics)
    language = lyrics.language if lyrics else None
    spaceless = is_spaceless(language)
    syl = Syllabifier(language)
    offset = timing_offset(words, melody) if words and melody else 0.0
    n_split = 0
    if words and melody:
        pieces, n_split = split_notes_at_words(melody, words, offset, tm, quant)
        if n_split:
            melody[:] = pieces
    assignment = align_words_to_notes(words, melody, offset)
    owner: dict[int, int] = {}
    for wi, (w, note_idx) in enumerate(zip(words, assignment)):
        w.notes = note_idx
        if not note_idx:
            continue
        pieces = syl.syllables(w.text, len(note_idx))
        for k, ni in enumerate(note_idx):
            owner[ni] = wi
            if k < len(pieces) - 1:
                # "-" = the word continues; a hyphenated word's piece already ends with one.
                melody[ni].lyric = pieces[k] if pieces[k].endswith("-") else pieces[k] + "-"
            elif k == len(pieces) - 1:
                melody[ni].lyric = pieces[k]
            else:
                melody[ni].lyric = "_"

    line_groups = group_lines(words, tm, section_starts_s)

    # Apply lyric edits to notes, then rebuild the words they touch.
    edited_words: set[int] = set()
    orphan_notes: list[int] = []
    for edit in sorted(edits or [], key=lambda e: e.note_tick):
        target = note_at(melody, edit.note_tick)
        if target is None:
            warnings.append(f"Ignored lyric edit at tick {edit.note_tick} (no melody note there).")
            continue
        text = edit.text.strip()
        melody[target].lyric = text or None
        if target in owner:
            edited_words.add(owner[target])
        elif text:
            orphan_notes.append(target)

    lines_words: list[list[LyricWord]] = []
    lines_spaces: list[list[bool]] = []  # per word: a space goes before it (see join_words)
    new_word_space = not spaceless  # words rebuilt from edited syllables
    last_tick = max(0, quant.total_ticks - quant.step)
    for grp in line_groups:
        out: list[LyricWord] = []
        on_notes: list[bool] = []
        spaces: list[bool] = []
        for w in grp:
            if w.index in edited_words:
                pairs = [(ni, melody[ni].lyric) for ni in w.notes]
                for k, (text, nis) in enumerate(words_from_syllables(pairs)):
                    out.append(_word_from_notes(text, nis, melody, 1.0))
                    on_notes.append(True)
                    spaces.append(w.space if k == 0 else new_word_space)
                continue
            spaces.append(w.space)
            if w.notes:
                first, last = melody[w.notes[0]], melody[w.notes[-1]]
                out.append(LyricWord(text=w.text, start_s=round(first.start_s, 6), end_s=round(last.end_s, 6),
                                     tick=first.tick, confidence=round(w.confidence, 3)))
                on_notes.append(True)
            else:
                # Not sung on a melody note: keep the ASR timing, corrected by the offset
                # measured on the words that did match, so it lines up with its neighbours.
                start, end = w.start - offset, w.end - offset
                tick = min(quant.snap(tm.seconds_to_tick(start)), last_tick)
                out.append(LyricWord(text=w.text, start_s=round(start, 6), end_s=round(end, 6), tick=tick,
                                     confidence=round(w.confidence, 3)))
                on_notes.append(False)
        _monotonic_ticks(out, on_notes)
        lines_words.append(out)
        lines_spaces.append(spaces)

    # Edited notes that had no word become words of the nearest line.
    for ni in orphan_notes:
        for text, nis in words_from_syllables([(ni, melody[ni].lyric)]):
            word = _word_from_notes(text, nis, melody, 1.0)
            target = _nearest_line(lines_words, word.start_s)
            if target is None:
                lines_words.append([word])
                lines_spaces.append([new_word_space])
            else:
                merged = sorted(zip([*lines_words[target], word], [*lines_spaces[target], new_word_space]),
                                key=lambda pair: pair[0].tick)
                lines_words[target] = [wd for wd, _ in merged]
                lines_spaces[target] = [sp for _, sp in merged]

    lines: list[LyricLine] = []
    for ws, sps in zip(lines_words, lines_spaces):
        kept = [(w, sp) for w, sp in zip(ws, sps) if w.text]
        if not kept:
            continue
        ws = [w for w, _ in kept]
        text = join_words([w.text for w in ws], [sp for _, sp in kept], spaceless)
        lines.append(LyricLine(start_s=min(w.start_s for w in ws), end_s=max(w.end_s for w in ws),
                               text=text, words=ws))
    lines.sort(key=lambda ln: ln.start_s)

    matched = sum(1 for w in words if w.notes)
    if words and melody:
        unmatched = len(words) - matched
        if unmatched > 0.25 * len(words):
            warnings.append(f"{unmatched} of {len(words)} lyric words could not be matched to melody notes.")
    if words:
        mean_conf = sum(w.confidence for w in words) / len(words)
        if mean_conf < 0.5:
            warnings.append(f"Lyrics transcription confidence is low ({mean_conf:.0%}); "
                            "fix words with the lyric edit.")
    return LyricsResult(lines, warnings, matched, len(words), n_split)


def _monotonic_ticks(words: list[LyricWord], on_notes: list[bool]) -> None:
    """Keep a line's word ticks in singing order. Words on melody notes are ordered by
    the alignment; a word without a note (ASR timing) is clamped between the word
    before it and the next word that is on a note."""
    prev: int | None = None
    for i, w in enumerate(words):
        tick = w.tick
        if not on_notes[i]:
            hi = next((words[j].tick for j in range(i + 1, len(words)) if on_notes[j]), None)
            if hi is not None and tick > hi:
                tick = hi
            if prev is not None and tick < prev:
                tick = prev
            if tick != w.tick:
                words[i] = w.model_copy(update={"tick": tick})
        prev = tick if prev is None else max(prev, tick)


def note_at(melody: list[MelodyNote], tick: int) -> int | None:
    """Index of the melody note that starts at or sounds through ``tick`` (how lyric edits find their note)."""
    ticks = [n.tick for n in melody]
    i = bisect.bisect_right(ticks, tick) - 1
    if i >= 0 and (melody[i].tick == tick or melody[i].tick <= tick < melody[i].tick + melody[i].dur):
        return i
    return None


def _word_from_notes(text: str, nis: list[int], melody: list[MelodyNote], conf: float) -> LyricWord:
    first, last = melody[nis[0]], melody[nis[-1]]
    return LyricWord(text=text, start_s=round(first.start_s, 6), end_s=round(last.end_s, 6), tick=first.tick,
                     confidence=conf)


def _nearest_line(lines: list[list[LyricWord]], t: float) -> int | None:
    best: int | None = None
    best_d = math.inf
    for i, ws in enumerate(lines):
        if not ws:
            continue
        a, b = min(w.start_s for w in ws), max(w.end_s for w in ws)
        d = 0.0 if a - 0.5 <= t <= b + 0.5 else min(abs(t - a), abs(t - b))
        if d < best_d:
            best, best_d = i, d
    return best if best_d <= 4.0 else None
