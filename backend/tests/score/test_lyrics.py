"""Lyrics: syllables, word -> note alignment, lines, continuation marks, edits."""

from __future__ import annotations

import pytest

from overtone.schema import LyricEdit, LyricsFile, MelodyNote, TimeSignature
from overtone.score.grid import build_grid
from overtone.score.lyrics import (Syllabifier, align_words_to_notes, build_lyrics, extract_words,
                                   heuristic_syllables, words_from_syllables)
from overtone.score.quantize import Quantizer
from overtone.score.timemap import TimeMap

from .synth import tool

SPB = 0.5


def setup():
    beats = [i * SPB for i in range(128)]
    g = build_grid(beats, beats[::4], 64.0)
    tm = TimeMap(g.bars, 480, TimeSignature())
    return tm, Quantizer(480, tm.total_ticks)


def notes_at(beats_and_durs) -> list[MelodyNote]:
    out = []
    for b, d in beats_and_durs:
        out.append(MelodyNote(tick=int(b * 480), dur=int(d * 480), midi=60, start_s=b * SPB + 0.01,
                              end_s=(b + d) * SPB - 0.04, confidence=0.9))
    return out


def lyrics_file(lines: list[list[tuple[str, float, float]]], language: str = "en") -> LyricsFile:
    segs = []
    for words in lines:
        segs.append({"start": words[0][1], "end": words[-1][2], "text": " ".join(w for w, _, _ in words),
                     "words": [{"text": w, "start": a, "end": b, "confidence": 0.9} for w, a, b in words]})
    return LyricsFile(tool=tool("vocals"), language=language, segments=segs)


@pytest.mark.parametrize("word,n,expected", [
    ("beautiful", 3, ["beau", "ti", "ful"]),
    ("beautiful", 2, ["beau", "tiful"]),
    ("beautiful", 1, ["beautiful"]),
    ("amazing", 3, ["a", "maz", "ing"]),
    ("tonight", 2, ["to", "night"]),
    ("melody", 3, ["me", "lo", "dy"]),
    ("love", 3, ["love"]),
    ("Walking", 2, ["Walk", "ing"]),
    ("city", 2, ["ci", "ty"]),
    ("road,", 1, ["road,"]),
    ("forever,", 3, ["for", "ev", "er,"]),
    ("\"Hello", 2, ["\"Hel", "lo"]),
    ("you're", 2, ["you're"]),
    ("rhythm", 2, ["rhythm"]),
    ("lately", 3, ["late", "ly"]),  # pyphen's split is trusted; the third note is a melisma
    ("understatement", 4, ["un", "der", "state", "ment"]),
    ("habit", 2, ["ha", "bit"]),
])
def test_syllables(word, n, expected):
    assert Syllabifier("en").syllables(word, n) == expected


def test_heuristic_syllables():
    assert heuristic_syllables("singing") == ["sing", "ing"]
    assert heuristic_syllables("little") == ["lit", "tle"]
    assert heuristic_syllables("grace") == ["grace"]
    assert heuristic_syllables("apron") == ["a", "pron"]
    assert heuristic_syllables("Maria") == ["Ma", "ri", "a"]
    assert heuristic_syllables("lately") == ["late", "ly"]
    assert heuristic_syllables("statement") == ["state", "ment"]
    assert heuristic_syllables("loves") == ["loves"]
    assert heuristic_syllables("hoped") == ["hoped"]
    assert len(heuristic_syllables("wanted")) == 2  # "-ed" after t/d and "-es" after s are sung
    assert len(heuristic_syllables("kisses")) == 2
    assert heuristic_syllables("around") == ["a", "round"]


def test_other_languages_and_unknown_language():
    assert Syllabifier("de").syllables("Sonnenschein", 3) == ["Son", "nen", "schein"]
    assert len(Syllabifier("xx").syllables("corazon", 3)) == 3  # heuristic fallback


def test_syllables_onto_notes_with_marks():
    tm, q = setup()
    melody = notes_at([(0, 1), (1, 1), (2, 1), (3, 1), (4, 1), (5, 1), (6, 2)])
    lf = lyrics_file([[("Beautiful", 0.0, 1.45), ("love", 1.5, 2.95), ("song", 3.0, 3.95)]])
    res = build_lyrics(lf, melody, tm, q, [])
    assert [n.lyric for n in melody] == ["Beau-", "ti-", "ful", "love", "_", "_", "song"]
    line = res.lines[0]
    assert line.text == "Beautiful love song"
    assert [w.tick for w in line.words] == [0, 1440, 2880]
    assert line.words[0].start_s == melody[0].start_s and line.words[0].end_s == melody[2].end_s
    assert res.matched_words == 3


def test_alignment_survives_word_timing_errors():
    tm, q = setup()
    melody = notes_at([(b, 1) for b in range(12)])
    texts = ["one", "two", "three", "four", "five", "six", "sev", "en", "nine", "ten", "e", "lev"]
    # Offsets up to about half the note spacing are recoverable (beyond that, the next note is closer).
    for offset in (-0.2, -0.1, 0.0, 0.15, 0.2):
        words = [(t, i * SPB + offset, i * SPB + offset + 0.4) for i, t in enumerate(texts)]
        for n in melody:
            n.lyric = None
        build_lyrics(lyrics_file([words]), melody, tm, q, [])
        assert [n.lyric for n in melody] == texts, offset


def test_unmatched_words_and_notes():
    tm, q = setup()
    melody = notes_at([(0, 1), (1, 1), (8, 1)])
    lf = lyrics_file([[("la", 0.0, 0.45), ("di", 0.5, 0.95), ("da", 2.5, 2.9)], [("hey", 4.0, 4.4)]])
    res = build_lyrics(lf, melody, tm, q, [])
    assert [n.lyric for n in melody] == ["la", "di", "hey"]
    assert [ln.text for ln in res.lines] == ["la di", "da", "hey"]  # a 1.5 s pause starts a new line
    da = res.lines[1].words[0]
    assert da.text == "da" and da.tick == q.snap(tm.seconds_to_tick(2.5)) and da.start_s == 2.5


def test_align_direct():
    melody = notes_at([(0, 1), (1, 0.5), (1.5, 0.5), (4, 1)])
    words = extract_words(lyrics_file([[("hel", 0.0, 0.4), ("lo", 0.5, 0.95)], [("there", 2.0, 2.4)]]))
    assert align_words_to_notes(words, melody) == [[0], [1, 2], [3]]
    assert align_words_to_notes([], melody) == []
    assert align_words_to_notes(words, []) == [[], [], []]


def test_line_grouping():
    tm, q = setup()
    lf = lyrics_file([
        [("one", 0.0, 0.4), ("two", 0.5, 0.9), ("three.", 1.0, 1.4), ("four", 1.5, 1.9), ("five", 2.0, 2.4)],
        [("six", 5.0, 5.4), ("seven", 5.5, 5.9)],
        [("eight", 6.0, 6.4)],  # a tiny segment right after: joined
        [("nine", 7.0, 7.3), ("ten", 8.0, 8.4)],  # crosses the section boundary at 8.0 s after a pause
        [("pick", 9.9, 10.0), ("up", 10.05, 10.4)],  # a pickup word just before a section start joins it
    ])
    res = build_lyrics(lf, [], tm, q, [0.0, 8.0, 10.0])
    assert [ln.text for ln in res.lines] == ["one two three.", "four five", "six seven eight", "nine", "ten",
                                             "pick up"]


def test_pickup_phrase_joins_the_next_section():
    # Real case (let_it_in): "...when I'm asleep" / pause / "There's" half a beat before the
    # chorus bar line, flowing into "something". The pickup must open the chorus line.
    tm, q = setup()
    lf = lyrics_file([
        [("feeds", 5.0, 5.4), ("when", 5.5, 5.8), ("asleep", 5.9, 6.6)],
        [("There's", 7.75, 8.05), ("something", 8.1, 8.6), ("inside", 8.7, 9.2)],
    ])
    res = build_lyrics(lf, [], tm, q, [0.0, 8.0])
    assert [ln.text for ln in res.lines] == ["feeds when asleep", "There's something inside"]
    # Real case (is_it_right): ASR segments abut with no gap ("truth" ends where "I've"
    # starts); the new segment is still a new phrase, and "I've" is the chorus's pickup.
    lf = lyrics_file([[("revealing", 6.8, 7.4), ("truth", 7.4, 7.85)],
                      [("I've", 7.85, 8.6), ("been", 8.6, 8.8), ("thinking", 8.8, 9.2)]])
    res = build_lyrics(lf, [], tm, q, [0.0, 8.0])
    assert [ln.text for ln in res.lines] == ["revealing truth", "I've been thinking"]


def test_phrase_ending_after_the_bar_line_stays_in_its_section():
    tm, q = setup()
    # Real case (is_it_right): "A game I don't wanna | play" - the last word lands on the
    # next section's first beat, then the singing stops.
    lf = lyrics_file([[("A", 6.2, 6.6), ("game", 6.6, 6.9), ("I", 6.9, 7.1), ("don't", 7.1, 7.5),
                       ("wanna", 7.5, 7.95), ("play", 7.95, 8.6)],
                      [("I've", 15.0, 15.5), ("been", 15.5, 16.0)]])
    res = build_lyrics(lf, [], tm, q, [0.0, 8.0])
    assert [ln.text for ln in res.lines] == ["A game I don't wanna play", "I've been"]
    # A phrase running on into the bar line with no pause before it is not a pickup either.
    lf = lyrics_file([[("and", 6.9, 7.2), ("I", 7.25, 7.5), ("said", 7.55, 7.95), ("hello", 8.0, 8.4)]])
    assert [ln.text for ln in build_lyrics(lf, [], tm, q, [0.0, 8.0]).lines] == ["and I said hello"]
    # But a phrase that goes on past the bar line is split there.
    lf = lyrics_file([[("and", 6.9, 7.2), ("I", 7.25, 7.5), ("said", 7.55, 7.95), ("hello", 8.0, 8.4),
                       ("to", 8.45, 8.6), ("you", 8.65, 8.9), ("my", 8.95, 9.1), ("friend", 9.15, 9.6)]])
    assert [ln.text for ln in build_lyrics(lf, [], tm, q, [0.0, 8.0]).lines] == ["and I said",
                                                                                   "hello to you my friend"]


def test_long_lines_split_at_the_best_break():
    tm, q = setup()
    text = "It starts with an itch and a tingle, and then it builds and expands."
    words = [(w, 0.3 * i, 0.3 * i + 0.25) for i, w in enumerate(text.split())]  # 14 words, no pauses
    res = build_lyrics(lyrics_file([words]), [], tm, q, [])
    assert [ln.text for ln in res.lines] == ["It starts with an itch and a tingle,", "and then it builds and expands."]
    # Without punctuation the longest pause wins; very long lines split recursively.
    words = [(f"w{i}", 0.3 * i + (0.5 if i >= 9 else 0.0), 0.3 * i + 0.25 + (0.5 if i >= 9 else 0.0))
             for i in range(30)]
    res = build_lyrics(lyrics_file([words]), [], tm, q, [])
    assert all(3 <= len(ln.words) <= 12 for ln in res.lines)
    assert res.lines[0].words[-1].text == "w8"
    assert sum(len(ln.words) for ln in res.lines) == 30


def test_hyphenated_words_keep_one_hyphen():
    syl = Syllabifier("en")
    assert syl.syllables("Oh-oh-oh-oh-oh-oh", 6) == ["Oh-", "oh-", "oh-", "oh-", "oh-", "oh"]
    assert syl.syllables("Oh-oh-oh-oh-oh-oh-oh.", 6) == ["Oh-", "oh-", "oh-", "oh-", "oh-", "oh-oh."]
    assert syl.syllables("well-known", 3) == ["well-", "known"]
    assert syl.syllables("twenty-one", 3) == ["twen", "ty-", "one"]
    tm, q = setup()
    melody = notes_at([(0, 0.5), (0.5, 0.5), (1, 0.5), (1.5, 1), (4, 1), (5, 1)])
    lf = lyrics_file([[("Oh-oh-oh", 0.0, 0.7), ("well-known", 2.0, 2.95)]])
    build_lyrics(lf, melody, tm, q, [])
    assert [n.lyric for n in melody] == ["Oh-", "oh-", "oh", "_", "well-", "known"]


def test_words_without_timing_are_spread():
    lf = LyricsFile(tool=tool("vocals"), language="en",
                    segments=[{"start": 1.0, "end": 3.0, "text": "a bb ccc", "words": []}])
    words = extract_words(lf)
    assert [w.text for w in words] == ["a", "bb", "ccc"]
    assert words[0].start == 1.0 and words[-1].end == pytest.approx(3.0)
    assert all(w.confidence == 0.3 for w in words)


def test_words_from_syllables():
    assert words_from_syllables([(0, "beau-"), (1, "ti-"), (2, "ful"), (3, "_"), (4, "day")]) == \
        [("beautiful", [0, 1, 2, 3]), ("day", [4])]
    assert words_from_syllables([(0, None), (1, "  "), (2, "oh")]) == [("oh", [2])]


def test_lyric_edits():
    tm, q = setup()
    melody = notes_at([(0, 1), (1, 1), (2, 1), (4, 1)])
    lf = lyrics_file([[("Hello", 0.0, 0.95), ("world", 1.0, 1.45)]])
    edits = [LyricEdit(note_tick=480, text="lo-"), LyricEdit(note_tick=960, text="there"),
             LyricEdit(note_tick=1920, text="again"), LyricEdit(note_tick=99999, text="x")]
    res = build_lyrics(lf, melody, tm, q, [], edits)
    assert [n.lyric for n in melody] == ["Hel-", "lo-", "there", "again"]
    assert res.lines[0].text == "Hello there again"
    assert any("Ignored lyric edit" in w for w in res.warnings)
    # Clearing a syllable removes the word from the line.
    melody = notes_at([(0, 1), (1, 1)])
    res = build_lyrics(lyrics_file([[("a", 0.0, 0.4), ("b", 0.5, 0.9)]]), melody, tm, q, [],
                       [LyricEdit(note_tick=480, text="")])
    assert [n.lyric for n in melody] == ["a", None]
    assert res.lines[0].text == "a"


def test_warnings_for_bad_lyrics():
    tm, q = setup()
    melody = notes_at([(0, 1)])
    lf = LyricsFile(tool=tool("vocals"), language="en", segments=[{
        "start": 10.0, "end": 14.0, "text": "w x y z",
        "words": [{"text": t, "start": 10.0 + i, "end": 10.5 + i, "confidence": 0.2} for i, t in enumerate("wxyz")]}])
    res = build_lyrics(lf, melody, tm, q, [])
    assert any("could not be matched" in w for w in res.warnings)
    assert any("confidence is low" in w for w in res.warnings)


def test_words_without_notes_use_the_measured_asr_offset():
    # Every word is transcribed 0.2 s late. "oh" has no melody note: its tick and times
    # get the same correction as the matched words, so it sits between its neighbours.
    tm, q = setup()
    melody = notes_at([(b, 1) for b in range(8)])
    late = 0.2
    words = [(f"w{b}", melody[b].start_s + late, melody[b].end_s + late) for b in range(8)]
    words.insert(3, ("oh", melody[2].start_s + 0.3 + late, melody[2].start_s + 0.45 + late))
    res = build_lyrics(lyrics_file([words]), melody, tm, q, [])
    line = res.lines[0]
    oh = next(w for w in line.words if w.text == "oh")
    assert oh.start_s == pytest.approx(melody[2].start_s + 0.3)
    assert oh.tick == q.snap(tm.seconds_to_tick(melody[2].start_s + 0.3)) == 1200  # not 1440 (ASR time)
    assert [w.tick for w in line.words] == sorted(w.tick for w in line.words)


def test_word_ticks_stay_in_singing_order():
    from overtone.schema import LyricWord
    from overtone.score.lyrics import _monotonic_ticks

    def lw(tick):
        return LyricWord(text="x", start_s=0, end_s=0, tick=tick)

    words = [lw(960), lw(2400), lw(1440), lw(500), lw(1920)]
    on_notes = [True, False, True, False, True]
    _monotonic_ticks(words, on_notes)
    assert [w.tick for w in words] == [960, 1440, 1440, 1440, 1920]


def test_words_sung_on_one_pitch_split_the_note():
    # "you and I" sung on one held pitch: the tracker hears one 3-beat note, the words say where
    # each syllable starts, so the note becomes three.
    tm, q = setup()
    melody = notes_at([(0, 1), (1, 3), (4, 1)])
    lf = lyrics_file([[("hold", 0.0, 0.45), ("you", 0.5, 0.75), ("and", 1.0, 1.2), ("I", 1.5, 1.9),
                       ("now", 2.0, 2.4)]])
    res = build_lyrics(lf, melody, tm, q, [])
    assert res.split_notes == 1
    assert [(n.tick, n.dur, n.lyric) for n in melody] == [
        (0, 480, "hold"), (480, 480, "you"), (960, 480, "and"), (1440, 480, "I"), (1920, 480, "now")]
    assert all(n.midi == 60 and n.confidence == 0.9 for n in melody)
    assert (melody[1].start_s, melody[1].end_s, melody[2].start_s, melody[3].end_s) == (0.51, 1.0, 1.0, 1.96)
    assert [w.tick for w in res.lines[0].words] == [0, 480, 960, 1440, 1920]


def test_notes_are_not_split_into_slivers_or_at_the_next_word():
    tm, q = setup()
    melody = notes_at([(0, 2), (2, 2)])  # 0.01-0.96 s, 1.01-1.96 s
    # "my" starts less than a 16th after "oh"; "love" starts in the last 0.15 s of the note (an
    # early transcription of the next note's word), so neither may cut the first note.
    lf = lyrics_file([[("oh", 0.0, 0.03), ("my", 0.04, 0.5), ("love", 0.85, 1.4)]])
    res = build_lyrics(lf, melody, tm, q, [])
    assert res.split_notes == 0
    assert [(n.tick, n.dur) for n in melody] == [(0, 960), (960, 960)]


def test_split_notes_at_words_direct():
    from overtone.score.lyrics import split_notes_at_words

    tm, q = setup()
    melody = notes_at([(0, 2)])
    words = extract_words(lyrics_file([[("a", 0.1, 0.2), ("b", 0.55, 0.6)]]))
    pieces, n = split_notes_at_words(melody, words, 0.0, tm, q)
    assert n == 1 and [(p.tick, p.dur) for p in pieces] == [(0, 480), (480, 480)]
    # the ASR offset is removed first: the same words transcribed 0.3 s late split the same way
    late = extract_words(lyrics_file([[("a", 0.4, 0.5), ("b", 0.85, 0.9)]]))
    assert [(p.tick, p.dur) for p in split_notes_at_words(melody, late, 0.3, tm, q)[0]] == [(0, 480), (480, 480)]
    assert split_notes_at_words(melody, late, 0.0, tm, q)[1] == 0  # uncorrected, "b" is in the note's tail


def test_spaceless_languages():
    from overtone.score.lyrics import is_spaceless, join_words

    assert is_spaceless("zh") and is_spaceless("zh-TW") and is_spaceless("ja") and is_spaceless("yue")
    assert is_spaceless("th") and is_spaceless("lo") and is_spaceless("my")
    assert not is_spaceless("en") and not is_spaceless("ko") and not is_spaceless(None) and not is_spaceless("")
    assert join_words(["我", "爱", "你"], [False, False, False], True) == "我爱你"
    assert join_words(["我", "爱", "你"], [False, False, False], False) == "我 爱 你"
    # Latin words always get their space; a script change only where the transcription had one
    assert join_words(["愛", "して", "I", "love", "you,", "ok"], [False] * 6, True) == "愛してI love you, ok"
    assert join_words(["愛", "して", "I", "love"], [False, False, True, False], True) == "愛して I love"
    assert join_words(["สวัส", "ดี", "ครับ"], [False, False, True], True) == "สวัสดี ครับ"


@pytest.mark.parametrize("language,seg_text,words,expected", [
    ("ja", "愛してる I love you", ["愛", "してる", "I", "love", "you"], "愛してる I love you"),
    ("zh", "我爱你", ["我", "爱", "你"], "我爱你"),
    ("th", "สวัสดี ครับ", ["สวัส", "ดี", "ครับ"], "สวัสดี ครับ"),
    ("en", "I love you", ["I", "love", "you"], "I love you"),
])
def test_line_text_follows_the_language(language, seg_text, words, expected):
    tm, q = setup()
    melody = notes_at([(b, 1) for b in range(len(words))])
    spans = [(w, b * SPB, b * SPB + 0.45) for b, w in enumerate(words)]
    lf = lyrics_file([spans], language=language)
    lf.segments[0].text = seg_text
    res = build_lyrics(lf, melody, tm, q, [])
    assert [ln.text for ln in res.lines] == [expected]
    assert [w.text for w in res.lines[0].words] == words


def test_spaceless_line_with_an_edited_word():
    tm, q = setup()
    melody = notes_at([(b, 1) for b in range(3)])
    lf = lyrics_file([[("我", 0.0, 0.45), ("爱", 0.5, 0.95), ("你", 1.0, 1.45)]], language="zh")
    lf.segments[0].text = "我爱你"
    res = build_lyrics(lf, melody, tm, q, [], [LyricEdit(note_tick=480, text="想")])
    assert [ln.text for ln in res.lines] == ["我想你"]
