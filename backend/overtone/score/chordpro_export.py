"""ChordPro export: chords inline with the lyrics, one environment per section.

* Header directives: title, key, tempo, time.
* Sections become {start_of_chorus}/{start_of_bridge}/{start_of_verse: Label}
  environments (intros, outros, instrumentals and lettered sections use the
  verse environment with their label).
* A lyric line takes the chord changes from where it starts up to two beats
  after its last word (or the next line). Each change is marked [Chord] before
  the syllable nearest to it (syllables come from the melody notes); a change
  during a long held syllable goes before the next syllable. Every line starts
  with the chord in force.
* A stretch of a bar or more without lyrics that has chord changes becomes
  chord-only lines, four bars to a line; a section with neither lyrics nor
  chord changes shows the chord still ringing.
* "As shown" options, matching the Chords & Lyrics chart: ``transpose`` moves
  the key and every chord (spelled for the new key), ``capo`` writes the
  guitar shapes (chords transposed down by the capo, with the chart's fixed
  shape names) under a {capo: N} directive, ``simple`` reduces chords to triads.
"""

from __future__ import annotations

import bisect
import dataclasses
import re
from collections import Counter
from dataclasses import dataclass

from ..schema import ChordEvent, LyricLine, Score, Section
from .lyrics import space_flags
from .theory import (LETTERS, ChordParseError, ChordSpec, Key, NoteName, parse_key, parse_symbol, plain_name,
                     spell_chord)
from .timemap import beat_ticks_for

BARS_PER_CHORD_LINE = 4
LINE_TAIL_BEATS = 2
# Guitar shape names, as the chart labels capo shapes (frontend GUITAR_NAMES).
SHAPE_NAMES = ("C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B")


# --------------------------------------------------------------------------- #
# Transpose, capo shapes, simple chords
# --------------------------------------------------------------------------- #


def transpose_key(key: Key, semitones: int) -> Key:
    """``key`` moved by ``semitones``, spelled with the fewest accidentals; a tie (F# vs Gb)
    keeps the direction of the original signature (flats for C major's relative, A minor)."""
    if semitones % 12 == 0:
        return key
    pc = (key.tonic_pc + semitones) % 12
    prefer = (1 if key.fifths > 0 else -1) if key.fifths else (-1 if key.mode == "minor" else 1)
    candidates = [Key(NoteName(letter, alter), key.mode) for letter in LETTERS for alter in (-1, 0, 1)
                  if NoteName(letter, alter).pc == pc]
    return min(candidates, key=lambda k: (abs(k.fifths), k.fifths * prefer < 0))


def _transpose_spec(spec: ChordSpec, semitones: int) -> ChordSpec:
    if semitones % 12 == 0:
        return spec
    steps = spec.bass_letter_steps
    if steps is None and spec.bass_name is not None:  # keep the slash bass's degree: G/B -> A/C#
        steps = (LETTERS.index(spec.bass_name.letter) - LETTERS.index(spec.root.letter)) % 7
    return dataclasses.replace(spec, root=plain_name((spec.root_pc + semitones) % 12, prefer_flats=False),
                               bass_letter_steps=steps, bass_name=None)


def _chord_as_shown(c: ChordEvent, semitones: int, key: Key, simple: bool, shapes: bool) -> ChordEvent:
    if c.root is None:  # N.C.
        return c
    if not shapes and semitones % 12 == 0:
        return c.model_copy(update={"symbol": c.simple}) if simple else c
    try:
        spec = parse_symbol(c.simple if simple else c.symbol)
    except ChordParseError:
        return c
    if spec is None:
        return c
    moved = _transpose_spec(spec, semitones)
    if shapes:
        suffix = moved.raw_suffix if moved.raw_suffix is not None else moved.quality.suffix
        bass = f"/{SHAPE_NAMES[moved.bass_pc]}" if moved.bass_pc is not None else ""
        symbol = f"{SHAPE_NAMES[moved.root_pc]}{suffix}{bass}"
    else:
        symbol = spell_chord(moved, key).symbol
    return c.model_copy(update={"symbol": symbol})


def as_shown(score: Score, transpose: int = 0, capo: int = 0, simple: bool = False) -> Score:
    """``score`` with its key and chord symbols as the chart shows them (see the module notes)."""
    key = parse_key(score.key.tonic, score.key.mode)
    if key is None or (transpose % 12 == 0 and capo == 0 and not simple):
        return score
    sounding = transpose_key(key, transpose)
    chords = [_chord_as_shown(c, transpose - capo, sounding, simple, capo > 0) for c in score.chords]
    return score.model_copy(update={"chords": chords, "key": score.key.model_copy(
        update={"tonic": str(sounding.tonic), "mode": sounding.mode, "fifths": sounding.fifths})})


@dataclass
class _Token:
    tick: int
    text: str
    word_start: bool  # a space goes before this token


def _escape(text: str) -> str:
    # "[" and "{" start chords and directives in ChordPro.
    return text.replace("[", "(").replace("]", ")").replace("{", "(").replace("}", ")")


def _mark(c: ChordEvent) -> str:
    return f"[{c.symbol}]"


_LETTER = re.compile(r"[\w']")


def _norm(s: str) -> str:
    return re.sub(r"[^\w']", "", s.lower())


def _cut_word(word: str, syllables: list[str]) -> list[str] | None:
    """Cut the word's own text where its syllables start, so hyphens and punctuation
    stay as written ("Oh-oh-oh." -> "Oh-", "oh-", "oh."); None when they do not spell it."""
    letters = [i for i, ch in enumerate(word) if _LETTER.match(ch)]
    counts = [len(_norm(s)) for s in syllables]
    if not all(counts) or sum(counts) != len(letters) or _norm(word) != _norm("".join(syllables)):
        return None
    cuts, pos = [0], 0
    for n in counts[:-1]:
        pos += n
        cuts.append(letters[pos])
    return [word[a:b] for a, b in zip(cuts, [*cuts[1:], len(word)])]


def _line_tokens(line: LyricLine, score: Score, melody_ticks: list[int]) -> list[_Token]:
    """Syllable tokens for a lyric line, from the melody notes when they spell the word."""
    tokens: list[_Token] = []
    words = line.words
    # Spaces between words as the line's text has them (none in Chinese, Japanese, Thai... lines).
    spaced = space_flags(line.text, [w.text for w in words], missing=True)
    for wi, w in enumerate(words):
        end_tick = words[wi + 1].tick if wi + 1 < len(words) else None
        lo = bisect.bisect_left(melody_ticks, w.tick)
        hi = bisect.bisect_left(melody_ticks, end_tick) if end_tick is not None else len(melody_ticks)
        syllables: list[tuple[int, str]] = []
        for n in score.melody[lo:hi]:
            lyr = (n.lyric or "").strip()
            if not lyr or lyr == "_":
                continue
            cont = len(lyr) > 1 and lyr.endswith("-")
            syllables.append((n.tick, lyr[:-1] if cont else lyr))
            if not cont:
                break
        pieces = _cut_word(w.text, [s for _, s in syllables]) if len(syllables) > 1 else None
        if pieces is not None:
            for k, ((tick, _), text) in enumerate(zip(syllables, pieces)):
                tokens.append(_Token(tick, _escape(text), k == 0 and spaced[wi]))
        else:
            tokens.append(_Token(w.tick, _escape(w.text), spaced[wi]))
    return tokens


def _render_line(tokens: list[_Token], marks: list[tuple[int, ChordEvent]], beat: int) -> str:
    before: dict[int, list[ChordEvent]] = {}
    trailing: list[ChordEvent] = []
    ticks = [t.tick for t in tokens]
    for tick, chord in sorted(marks, key=lambda m: m[0]):
        i = bisect.bisect_right(ticks, tick) - 1  # token sounding at the change
        nxt = i + 1
        if i < 0:
            target = 0
        elif ticks[i] == tick:
            target = i
        elif nxt < len(tokens) and ticks[nxt] - tick <= tick - ticks[i]:
            target = nxt  # nearer the next syllable (a tie too: the change comes after this one starts)
        elif tick - ticks[i] <= beat // 2 and i not in before:
            target = i  # just after the syllable starts, and it has no chord of its own yet
        elif nxt < len(tokens):
            target = nxt  # change during a held syllable: mark the next one
        else:
            trailing.append(chord)
            continue
        before.setdefault(target, []).append(chord)
    out: list[str] = []
    for i, tok in enumerate(tokens):
        if tok.word_start and out:
            out.append(" ")
        chords = before.get(i, [])
        if chords:
            out.append(" ".join(_mark(c) for c in chords))
        out.append(tok.text)
    if trailing:
        out.append(" " + " ".join(_mark(c) for c in trailing))
    return "".join(out)


def _chord_only_lines(chords: list[ChordEvent], t0: int, t1: int, score: Score,
                      active: ChordEvent | None) -> list[str]:
    """Chord-only lines for [t0, t1), four full bars to a line (a pickup rides with the first)."""
    bars = [b for b in score.bars if b.tick + b.ticks > t0 and b.tick < t1]
    groups: list[list] = []
    for b in bars:
        if not groups or (sum(1 for x in groups[-1] if not x.pickup) >= BARS_PER_CHORD_LINE and not b.pickup):
            groups.append([])
        groups[-1].append(b)
    lines: list[str] = []
    for group in groups:
        g0 = max(t0, group[0].tick)
        g1 = min(t1, group[-1].tick + group[-1].ticks)
        inside = [c for c in chords if g0 <= c.tick < g1]
        held = active if active is not None and active.tick <= g0 < active.tick + active.dur else None
        shown = ([held] if held is not None and (not inside or inside[0].tick > g0) else []) + inside
        if shown:
            lines.append(" ".join(_mark(c) for c in shown))
        if inside:
            active = inside[-1]
    return lines


def _environment(label: str) -> str:
    low = label.lower()
    if low.startswith("chorus"):
        return "chorus"
    if low.startswith("bridge"):
        return "bridge"
    return "verse"


def _active_at(chords: list[ChordEvent], tick: int) -> ChordEvent | None:
    for c in chords:
        if c.tick <= tick < c.tick + c.dur:
            return c
    return None


def _bar_start(score: Score, tick: int) -> int:
    ticks = [b.tick for b in score.bars]
    i = max(0, bisect.bisect_right(ticks, tick) - 1)
    return ticks[i] if ticks else 0


def _section_body(score: Score, s0: int, s1: int, lines: list[LyricLine], chords: list[ChordEvent],
                  beat: int, bar_len: int, melody_ticks: list[int]) -> list[str]:
    sec_chords = [c for c in chords if s0 <= c.tick < s1]
    body: list[str] = []
    cursor = s0

    def instrumental(a: int, b: int) -> None:
        if any(a <= c.tick < b for c in sec_chords):
            starts_on_a = any(c.tick == a for c in sec_chords)
            active = None if starts_on_a else _active_at(chords, a)
            body.extend(_chord_only_lines(sec_chords, a, b, score, active if active and active.root else None))

    for li, line in enumerate(lines):
        first = line.words[0].tick
        next_first = lines[li + 1].words[0].tick if li + 1 < len(lines) else s1
        lead_bar = _bar_start(score, first)
        if lead_bar - cursor >= bar_len:
            instrumental(cursor, lead_bar)
            cursor = lead_bar
        tail = min(next_first, max(first, line.words[-1].tick) + LINE_TAIL_BEATS * beat)
        if li + 1 == len(lines) and s1 - tail < bar_len:
            tail = s1  # a short ending stays on the last line
        marks = [(c.tick, c) for c in sec_chords if cursor <= c.tick < tail]
        active = _active_at(chords, first)
        if active is not None and active.root is not None and not any(t <= first for t, _ in marks):
            marks.insert(0, (first, active))
        body.append(_render_line(_line_tokens(line, score, melody_ticks), marks, beat))
        cursor = max(cursor, tail)
    if cursor < s1:
        instrumental(cursor, s1)
    if not body:
        # No lyrics and no chord changes: show the chord that is still ringing.
        held = _active_at(chords, s0)
        if held is not None and held.root is not None:
            body.append(_mark(held))
    return body


def _line_sections(lines: list[LyricLine], score: Score) -> list[int]:
    """Section index of each lyric line: the section holding most of its words (ties go
    to the later one), so a line opening with a pickup sung just before a section's
    first bar ("There's | something ...") belongs to that section, not the one before."""
    if not score.sections:
        return [0] * len(lines)
    starts = [score.bars[s.start_bar].tick for s in score.sections]
    out = []
    for ln in lines:
        counts = Counter(max(0, bisect.bisect_right(starts, w.tick) - 1) for w in ln.words)
        out.append(max(counts, key=lambda k: (counts[k], k)))
    return out


def to_chordpro(score: Score, *, transpose: int = 0, capo: int = 0, simple: bool = False) -> str:
    """The score as ChordPro; the options give the chart as shown (see the module notes)."""
    score = as_shown(score, transpose, capo, simple)
    beat = beat_ticks_for(score.ppq, score.time_signature)
    bar_len = score.time_signature.numerator * beat
    key = parse_key(score.key.tonic, score.key.mode)
    out = [f"{{title: {score.title or 'Untitled'}}}"]
    if key is not None:
        out.append(f"{{key: {key.short_name}}}")
    if capo > 0:
        out.append(f"{{capo: {capo}}}")
    out.append(f"{{tempo: {round(score.tempo_bpm)}}}")
    out.append(f"{{time: {score.time_signature.numerator}/{score.time_signature.denominator}}}")

    bars = score.bars
    total = bars[-1].tick + bars[-1].ticks if bars else 0
    chords = sorted(score.chords, key=lambda c: c.tick)
    melody_ticks = [n.tick for n in score.melody]
    lines = sorted((ln for ln in score.lyrics if ln.words), key=lambda ln: ln.words[0].tick)
    sections: list[Section | None] = list(score.sections) or [None]
    line_section = _line_sections(lines, score)
    for si, sec in enumerate(sections):
        if sec is None:
            s0, s1 = 0, total
        else:
            s0 = bars[sec.start_bar].tick
            s1 = bars[sec.end_bar - 1].tick + bars[sec.end_bar - 1].ticks
        sec_lines = [ln for ln, k in zip(lines, line_section) if k == si]
        body = _section_body(score, s0, s1, sec_lines, chords, beat, bar_len, melody_ticks)
        if not body:
            continue
        out.append("")
        if sec is None:
            out += body
            continue
        env = _environment(sec.label)
        out.append(f"{{start_of_{env}: {sec.label}}}")
        out += body
        out.append(f"{{end_of_{env}}}")
    return "\n".join(out) + "\n"
