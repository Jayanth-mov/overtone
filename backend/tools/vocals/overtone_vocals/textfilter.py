"""Clean Whisper's lyric transcription: drop hallucinations, loops and annotations.

Pure Python on plain data (no model), so every rule is unit-tested.  The checks, in order
(:func:`clean_segments`):

1. **Annotations.** ``[Music]``, ``(upbeat music)``, ``♪`` and similar are not lyrics.  Square
   brackets are always annotations; parentheses only when they describe a sound, because
   lyrics use them for backing vocals ("(lately)", "(no, no, no)").
2. **Stock phrases.** Whisper's training captions leak into silence and music: "Thank you
   for watching", "Subtitles by ...", "Untertitel der Amara.org-Community", "ご視聴ありがとう
   ございました".  Caption credits and URLs never occur in lyrics: the words from such a
   phrase on are dropped (a whole segment when it holds a URL or Amara.org).  Short replies
   that can be lyrics ("thank you") go only when the vocals stem is silent under them.
3. **Vocal support.** Each word is checked against the vocal activity of the stem; words
   sung into silence are invented.  A segment whose words are mostly unsupported is dropped.
4. **Loops.** A word or phrase repeated back-to-back far more often than any song does is
   cut to a plausible number of repeats, and a segment that repeats the previous one over
   the same stretch of time is dropped.
5. **Squashed words.** Runs of words crammed into (near) zero time are an alignment
   breakdown, typical at the tail of a loop.
6. **Pauses.** Segments are split at long silences between words, so each one is closer to
   a sung line, and their text is rebuilt from the surviving words, with Whisper's own
   spacing (none between the characters of Chinese, Japanese, Thai...).
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field, replace
from typing import Callable

# Phrases from subtitle/caption credits: never lyrics.  Matched at the start of any word of a
# segment; that word and everything after it are dropped.
_NEVER_LYRICS = [
    r"subtitles? (by|made by|created by|provided by)",
    r"(subtitled|captioned|captions?|transcribed|translated|transcription) by",
    r"amara\.?org",
    r"please (like and )?subscribe",
    r"(like and |and )?subscribe to (my|our|the) channel",
    # "Thank you for watching over me" is a lyric: these only count at the end of the text,
    # or followed by the sign-off words a caption goes on with.
    r"(thanks?|thank you)( (so|very) much)? for (watching|listening)"
    r"(\W*$|\W+(see|please|don't|bye|guys|everyone|everybody)\b)",
    r"see you (in the )?next (video|episode)",
    r"www\.|https?://|\.com\b",
    r"copyright|all rights reserved",
    r"♪+",
    # Whisper's caption credits in other languages (its training subtitles).
    r"untertitel(ung)? (im auftrag|der|von|by)",
    r"im auftrag des zdf",
    r"sous-titr(es|age) (r[ée]alis[ée]s|par|fait)",
    r"subt[ií]tulos? (realizados|por|hechos)",
    r"sottotitoli (creati|a cura|di)",
    r"legendas? (pela|por|feitas)",
    r"ondertiteld door",
    r"napisy (stworzone|wykonane|by)",
    r"субтитр(ы|ов)? (сделал|делал|создавал|подготовил)",
    r"редактор субтитров",
    r"продолжение следует",
    r"ご視聴ありがとうございました",
    r"ご視聴ありがとう",
    r"チャンネル登録",
    r"字幕(由|提供|製作|制作|:|：)",
    r"(谢谢|謝謝)(观看|觀看|收看)",
    r"請不吝點贊",
    r"시청해 ?주셔서 감사합니다",
    r"구독과 좋아요",
]
# Never in lyrics wherever they occur: the whole segment is a caption credit.
_NEVER_ANYWHERE = [r"amara\.?org", r"www\.", r"https?://", r"\.(com|org|net)\b"]
# Short replies Whisper emits for silence; fine as lyrics only where someone sings.
_SILENCE_PHRASES = [
    r"(thank you|thanks)( (so|very) much)?( (everyone|everybody|all))?",
    r"you",
    r"bye( bye)?",
    r"(okay|ok|oh|uh|um|hmm|mm+|ah)",
    r"the end",
    r"music",
]
_NEVER_RE = re.compile(r"^\W*(" + "|".join(_NEVER_LYRICS) + r")", re.IGNORECASE)
_NEVER_ANYWHERE_RE = re.compile("|".join(_NEVER_ANYWHERE), re.IGNORECASE)
_SILENCE_RE = re.compile(r"^(" + "|".join(_SILENCE_PHRASES) + r")$", re.IGNORECASE)
# Words that make a parenthesised group a sound annotation rather than a sung aside: the
# group must hold at least one of _SOUND_WORDS and otherwise only _ANNOTATION_WORDS, so
# "(soft piano music playing)" goes while "(no, no, no)" and "(lately)" stay.
_SOUND_WORDS = {
    "music", "musical", "instrumental", "applause", "laughter", "laughing", "laughs", "silence",
    "singing", "sings", "humming", "hums", "inaudible", "indistinct", "playing", "plays", "guitar",
    "piano", "drums", "drum", "beat", "beats", "bass", "cheering", "crowd", "bell", "bells", "whistling",
    "breathing", "sighs", "sighing", "vocalizing", "vocalising", "speaking", "audio", "intro", "outro",
    "chorus", "verse", "bridge", "refrain", "hook", "solo", "instrumentals", "clapping", "claps",
}
_ANNOTATION_WORDS = {
    "no", "the", "a", "an", "and", "in", "of", "with", "on", "out", "up", "down", "soft", "softly", "gentle",
    "gently", "dramatic", "upbeat", "slow", "fast", "loud", "quiet", "quietly", "light", "intense", "sad",
    "mellow", "electronic", "acoustic", "background", "continues", "continuing", "fades", "fading", "ends",
    "ending", "starts", "begins", "foreign", "language", "pre", "repeat", "repeats", "x2", "x3",
}
# A group with one of these is an annotation unless it reads like a sung line (has a pronoun).
_STRONG_SOUND_WORDS = {"music", "instrumental", "applause", "laughter", "inaudible", "indistinct"}
_PRONOUNS = {"i", "i'm", "i've", "i'll", "i'd", "me", "my", "you", "you're", "your", "we", "us", "our", "he",
             "him", "his", "she", "her", "they", "them", "their", "it's"}
_MUSIC_SYMBOLS = set("♪♫♩♬🎵🎶")


@dataclass
class Word:
    start: float
    end: float
    text: str
    prob: float  # 0..1 (Whisper's mean token probability)
    support: float = 1.0  # fraction of the word's time with vocal activity
    space: bool = True  # Whisper put a space before it (False inside Chinese, Japanese, Thai...)


@dataclass
class Segment:
    start: float
    end: float
    words: list[Word]
    avg_logprob: float = 0.0
    no_speech_prob: float = 0.0
    compression_ratio: float = 1.0
    temperature: float = 0.0
    notes: list[str] = field(default_factory=list)  # why things were removed (diagnostics)

    @property
    def text(self) -> str:
        return join_words(self.words)


@dataclass
class FilterConfig:
    min_word_support: float = 0.05  # a word needs at least this much vocal activity ...
    support_margin_s: float = 0.15  # ... within this margin around it
    min_segment_support: float = 0.35  # mean support of a segment's words
    max_repeats_word: int = 4  # "oh oh oh oh" is fine; a fifth repeat is suspicious ...
    max_repeats_phrase: int = 3  # ... as is a fourth repeat of a phrase
    # A run of repeats is still believed when every repeat is sung: it takes real time and
    # has vocals under it (Whisper's loops are squashed or run over silence).  Then only a
    # run longer than these is cut.
    max_repeats_word_sung: int = 16
    max_repeats_phrase_sung: int = 6
    sung_word_s: float = 0.08
    sung_support: float = 0.5
    max_ngram: int = 8
    squash_s: float = 0.025  # a word shorter than this ...
    squash_run: int = 3  # ... in a run of this many such words is dropped
    split_gap_s: float = 1.2  # split segments at pauses longer than this
    garbage_logprob: float = -1.5  # a segment this unlikely ...
    garbage_prob: float = 0.25  # ... whose words average below this is dropped


def normalize(text: str) -> str:
    """Lower-case, strip accents and punctuation (for comparisons, not for output)."""
    t = unicodedata.normalize("NFKD", text)
    t = "".join(c for c in t if not unicodedata.combining(c))
    t = t.lower().replace("’", "'")
    t = re.sub(r"[^\w\s']", " ", t)
    return re.sub(r"\s+", " ", t).strip()


def join_words(words: list[Word]) -> str:
    """The words as text, spaced the way Whisper spaced them."""
    parts: list[str] = []
    for w in words:
        if not w.text:
            continue
        if parts and w.space:
            parts.append(" ")
        parts.append(w.text)
    return "".join(parts).strip()


def _is_symbolic(text: str) -> bool:
    core = text.strip()
    return not core or all(c in _MUSIC_SYMBOLS or not c.isalnum() for c in core)


# --------------------------------------------------------------------------- 1. annotations


def is_sound_annotation(inner: str) -> bool:
    """Whether the normalised text of a parenthesised group describes a sound, not a sung aside."""
    tokens = inner.split()
    if not tokens:
        return False
    if any(t in _SOUND_WORDS for t in tokens) and all(t in _SOUND_WORDS or t in _ANNOTATION_WORDS for t in tokens):
        return True
    return (len(tokens) <= 4 and any(t in _STRONG_SOUND_WORDS for t in tokens)
            and not any(t in _PRONOUNS for t in tokens))


def drop_annotations(words: list[Word]) -> list[Word]:
    """Remove bracketed sound annotations and music symbols."""
    out: list[Word] = []
    i = 0
    while i < len(words):
        w = words[i]
        t = w.text.strip()
        if t.startswith("[") or t.startswith("("):
            closer = "]" if t.startswith("[") else ")"
            j = i
            while j < len(words) and closer not in words[j].text:
                j += 1
            if j < len(words):
                inner = normalize(" ".join(x.text for x in words[i:j + 1]))
                if closer == "]" or is_sound_annotation(inner):
                    i = j + 1
                    continue
        if _is_symbolic(t):
            i += 1
            continue
        # strip music symbols glued to a word ("♪Hello")
        cleaned = "".join(c for c in w.text if c not in _MUSIC_SYMBOLS).strip()
        if cleaned:
            out.append(replace(w, text=cleaned))
        i += 1
    return out


def join_hyphenated(words: list[Word], max_gap_s: float = 0.3) -> list[Word]:
    """Re-join words Whisper split at a hyphen ("self" + "-aware" -> "self-aware")."""
    out: list[Word] = []
    for w in words:
        t = w.text
        if out and len(t) > 1 and t[0] in "-‐–" and t[1].isalnum() and w.start - out[-1].end <= max_gap_s \
                and not out[-1].text.endswith(("-", ",", ".", "!", "?", ";", ":")):
            p = out[-1]
            out[-1] = replace(p, end=max(p.end, w.end), text=p.text + "-" + t[1:], prob=(p.prob + w.prob) / 2,
                              support=min(p.support, w.support))
            continue
        out.append(w)
    return out


# --------------------------------------------------------------------------- 2. stock phrases


def is_never_lyrics(text: str) -> bool:
    """The text starts with a caption credit, or holds a URL or Amara.org anywhere."""
    t = text.strip()
    return bool(_NEVER_RE.search(t) or _NEVER_ANYWHERE_RE.search(t))


def cut_never_lyrics(words: list[Word]) -> tuple[list[Word], str | None]:
    """The words before the first caption credit (none when there is a URL or Amara.org),
    and the text that was cut (None when nothing was)."""
    text = join_words(words)
    if _NEVER_ANYWHERE_RE.search(text):
        return [], text
    for i in range(len(words)):
        rest = join_words(words[i:])
        if _NEVER_RE.search(rest):
            return words[:i], rest
    return words, None


def is_silence_phrase(text: str) -> bool:
    return bool(_SILENCE_RE.match(normalize(text)))


# --------------------------------------------------------------------------- 4. loops


def _sung(words: list[Word], cfg: FilterConfig) -> bool:
    """Every word takes real time and has vocals under it (not a squashed or silent loop)."""
    return all(w.end - w.start >= cfg.sung_word_s and w.support >= cfg.sung_support for w in words)


def collapse_repeats(words: list[Word], cfg: FilterConfig) -> tuple[list[Word], int]:
    """Cut back-to-back repeats of a word or phrase beyond a plausible count.

    A run of repeats longer than ``max_repeats_word`` / ``max_repeats_phrase`` is cut to that
    many, unless every word in it is sung (:func:`_sung`), which raises the limit to
    ``max_repeats_word_sung`` / ``max_repeats_phrase_sung`` ("oh oh oh oh oh oh" over six
    notes is a lyric).  Returns the kept words and how many were removed.
    """
    tokens = [normalize(w.text) for w in words]
    keep = [True] * len(words)
    i = 0
    removed = 0
    while i < len(tokens):
        best_n, best_k = 0, 1
        for n in range(1, min(cfg.max_ngram, (len(tokens) - i) // 2) + 1):
            unit = tokens[i:i + n]
            if not any(unit):
                continue
            k = 1
            while tokens[i + k * n:i + (k + 1) * n] == unit:
                k += 1
            allowed = cfg.max_repeats_word if n == 1 else cfg.max_repeats_phrase
            if k > allowed and k * n > best_k * best_n:
                best_n, best_k = n, k
        if best_n:
            run = words[i:i + best_k * best_n]
            if _sung(run, cfg):
                allowed = cfg.max_repeats_word_sung if best_n == 1 else cfg.max_repeats_phrase_sung
            else:
                allowed = cfg.max_repeats_word if best_n == 1 else cfg.max_repeats_phrase
            for j in range(i + min(allowed, best_k) * best_n, i + best_k * best_n):
                keep[j] = False
                removed += 1
            i += best_k * best_n
        else:
            i += 1
    return [w for w, k in zip(words, keep) if k], removed


def drop_squashed(words: list[Word], cfg: FilterConfig) -> tuple[list[Word], int]:
    """Drop runs of ``squash_run`` or more words that each last under ``squash_s``."""
    short = [(w.end - w.start) < cfg.squash_s for w in words]
    keep = [True] * len(words)
    i = 0
    while i < len(words):
        if not short[i]:
            i += 1
            continue
        j = i
        while j < len(words) and short[j]:
            j += 1
        if j - i >= cfg.squash_run:
            for k in range(i, j):
                keep[k] = False
        i = j
    out = [w for w, k in zip(words, keep) if k]
    return out, len(words) - len(out)


# --------------------------------------------------------------------------- 6. pauses


def split_at_pauses(seg: Segment, gap_s: float) -> list[Segment]:
    if not seg.words:
        return []
    parts: list[list[Word]] = [[seg.words[0]]]
    for prev, w in zip(seg.words, seg.words[1:]):
        if w.start - prev.end > gap_s:
            parts.append([w])
        else:
            parts[-1].append(w)
    return [Segment(start=p[0].start, end=p[-1].end, words=p, avg_logprob=seg.avg_logprob,
                    no_speech_prob=seg.no_speech_prob, compression_ratio=seg.compression_ratio,
                    temperature=seg.temperature) for p in parts]


# --------------------------------------------------------------------------- pipeline


def clean_segments(segments: list[Segment], support: Callable[[float, float, float], float] | None,
                   cfg: FilterConfig | None = None, log: Callable[[str], None] | None = None) -> list[Segment]:
    """Apply all checks (see module docstring).  ``support(start, end, margin)`` returns the
    fraction of vocal activity around a word; ``None`` skips the vocal-support checks."""
    cfg = cfg or FilterConfig()
    say = log or (lambda _m: None)
    out: list[Segment] = []
    for seg in segments:
        words = join_hyphenated(drop_annotations(seg.words))
        if not words:
            if seg.words:
                say(f"dropped annotation-only segment at {seg.start:.2f}s: {join_words(seg.words)!r}")
            continue
        words, cut = cut_never_lyrics(words)
        if cut is not None:
            say(f"dropped stock phrase at {seg.start:.2f}s: {cut!r}")
        if not words:
            continue
        text = join_words(words)

        if support is not None:
            for w in words:
                w.support = support(w.start, w.end, cfg.support_margin_s)
            mean_support = sum(w.support for w in words) / len(words)
            if mean_support < cfg.min_segment_support:
                say(f"dropped segment without vocals under it at {seg.start:.2f}s "
                    f"(support {mean_support:.2f}): {text!r}")
                continue
            if is_silence_phrase(text) and mean_support < 0.6:
                say(f"dropped silence phrase at {seg.start:.2f}s: {text!r}")
                continue
            kept = [w for w in words if w.support >= cfg.min_word_support]
            if len(kept) < len(words):
                say(f"dropped {len(words) - len(kept)} word(s) sung into silence at {seg.start:.2f}s")
            words = kept
            if not words:
                continue

        mean_prob = sum(w.prob for w in words) / len(words)
        if seg.avg_logprob < cfg.garbage_logprob and mean_prob < cfg.garbage_prob:
            say(f"dropped improbable segment at {seg.start:.2f}s (logprob {seg.avg_logprob:.2f}, "
                f"word prob {mean_prob:.2f}): {join_words(words)!r}")
            continue

        words, n_loop = collapse_repeats(words, cfg)
        if n_loop:
            say(f"cut {n_loop} looped word(s) at {seg.start:.2f}s")
        words, n_sq = drop_squashed(words, cfg)
        if n_sq:
            say(f"dropped {n_sq} squashed word(s) at {seg.start:.2f}s")
        if not words:
            continue

        new = Segment(start=words[0].start, end=words[-1].end, words=words, avg_logprob=seg.avg_logprob,
                      no_speech_prob=seg.no_speech_prob, compression_ratio=seg.compression_ratio,
                      temperature=seg.temperature)
        # A segment that repeats the previous one over the same stretch of time is a loop.
        if out:
            prev = out[-1]
            overlap = min(prev.end, new.end) - max(prev.start, new.start)
            if normalize(prev.text) == normalize(new.text) and overlap > 0.5 * (new.end - new.start):
                say(f"dropped repeated segment at {new.start:.2f}s: {new.text!r}")
                continue
        out.extend(split_at_pauses(new, cfg.split_gap_s))

    # Keep time order and make words monotonic (Whisper's windows can overlap slightly).
    out.sort(key=lambda s: s.start)
    last_end = 0.0
    final: list[Segment] = []
    for seg in out:
        words = []
        for w in seg.words:
            start = max(w.start, last_end)
            end = max(w.end, start)
            words.append(replace(w, start=start, end=end))
            last_end = end
        final.append(Segment(start=words[0].start, end=words[-1].end, words=words, avg_logprob=seg.avg_logprob,
                             no_speech_prob=seg.no_speech_prob, compression_ratio=seg.compression_ratio,
                             temperature=seg.temperature))
    return final
