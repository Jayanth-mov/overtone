"""Hallucination, loop and annotation filters for Whisper's lyric output."""

from __future__ import annotations

import pytest

from overtone_vocals.textfilter import (
    FilterConfig,
    Segment,
    Word,
    clean_segments,
    collapse_repeats,
    drop_annotations,
    drop_squashed,
    is_never_lyrics,
    is_silence_phrase,
    normalize,
    split_at_pauses,
)


def words(text: str, start: float = 0.0, step: float = 0.3, prob: float = 0.9) -> list[Word]:
    out = []
    for i, tok in enumerate(text.split()):
        out.append(Word(start + i * step, start + i * step + step * 0.8, tok, prob))
    return out


def seg(text: str, start: float = 0.0, step: float = 0.3, **kw) -> Segment:
    ws = words(text, start, step)
    return Segment(start=ws[0].start, end=ws[-1].end, words=ws, **kw)


def always(_s: float, _e: float, _m: float) -> float:
    return 1.0


def never(_s: float, _e: float, _m: float) -> float:
    return 0.0


def texts(segments: list[Segment]) -> list[str]:
    return [s.text for s in segments]


def test_annotations_are_removed_but_sung_asides_kept():
    out = drop_annotations(words("[Music] I've been thinking (lately) ♪ (upbeat music) yeah ♪♪"))
    assert [w.text for w in out] == ["I've", "been", "thinking", "(lately)", "yeah"]
    out = drop_annotations(words("(soft piano music playing) hello"))
    assert [w.text for w in out] == ["hello"]
    out = drop_annotations(words("♪Hello world♪"))
    assert [w.text for w in out] == ["Hello", "world"]


def test_stock_phrases():
    assert is_never_lyrics("Thank you for watching!")
    assert is_never_lyrics("Subtitles by the Amara.org community")
    assert is_never_lyrics("Please subscribe to my channel.")
    assert not is_never_lyrics("Thank you for loving me")
    assert is_silence_phrase("Thank you.")
    assert is_silence_phrase("you")
    assert not is_silence_phrase("Thank you for loving me")


def test_stock_phrase_segment_dropped_even_over_vocals():
    out = clean_segments([seg("Thanks for watching!", 10.0)], support=always)
    assert out == []


def test_silence_phrase_needs_vocals_under_it():
    s = [seg("Thank you.", 3.0)]
    assert texts(clean_segments(s, support=always)) == ["Thank you."]
    assert clean_segments([seg("Thank you.", 3.0)], support=lambda a, b, m: 0.4) == []


def test_words_sung_into_silence_are_dropped():
    def support(start, end, margin):
        return 1.0 if start < 1.0 else 0.0

    out = clean_segments([seg("all day and all night long now", 0.0, step=0.3)], support=support)
    assert texts(out) == ["all day and all"]


def test_segment_without_vocals_is_dropped():
    assert clean_segments([seg("you you you", 50.0)], support=never) == []


def test_word_loops_are_cut():
    # Whisper's loop: crammed into little time (60 ms per word)
    kept, removed = collapse_repeats(words("baby " * 9 + "come back", step=0.06), FilterConfig())
    assert [w.text for w in kept] == ["baby"] * 4 + ["come", "back"]
    assert removed == 5
    kept, _ = collapse_repeats(words("oh oh oh oh yeah", step=0.06), FilterConfig())
    assert len(kept) == 5  # four repeats are fine


def test_loop_over_silence_is_cut():
    ws = words("yeah " * 8)
    for w in ws:
        w.support = 0.1
    kept, removed = collapse_repeats(ws, FilterConfig())
    assert len(kept) == 4 and removed == 4


def test_sung_repeats_are_kept():
    # "oh oh oh oh oh oh oh" over seven notes, each sung for 240 ms with vocals under it
    kept, removed = collapse_repeats(words("oh " * 7), FilterConfig())
    assert removed == 0
    # ...but even sung, twenty in a row is a loop
    kept, removed = collapse_repeats(words("oh " * 20), FilterConfig())
    assert len(kept) == 16


def test_phrase_loops_are_cut():
    line = "I don't know "
    kept, removed = collapse_repeats(words(line * 7, step=0.05), FilterConfig())
    assert [w.text for w in kept] == ("I don't know " * 3).split()
    assert removed == 12
    kept, removed = collapse_repeats(words(line * 7), FilterConfig())  # sung: up to six
    assert removed == 3
    kept, removed = collapse_repeats(words("is it right is it right", step=0.05), FilterConfig())
    assert removed == 0


def test_loop_comparison_ignores_case_and_punctuation():
    kept, removed = collapse_repeats(words("Hey, hey hey. Hey! hey hey", step=0.05), FilterConfig())
    assert removed == 2


def test_squashed_words_are_dropped():
    ws = words("one two") + [Word(1.0, 1.0, "a", 0.5), Word(1.0, 1.01, "b", 0.5), Word(1.01, 1.02, "c", 0.5)]
    kept, removed = drop_squashed(ws, FilterConfig())
    assert [w.text for w in kept] == ["one", "two"]
    assert removed == 3
    # one short word on its own is fine
    kept, removed = drop_squashed(words("one two") + [Word(1.0, 1.01, "a", 0.5)], FilterConfig())
    assert removed == 0


def test_repeated_overlapping_segment_is_dropped_but_a_real_repeat_is_kept():
    a = seg("oh but is it right", 10.0)
    b = seg("oh but is it right", 10.1)
    c = seg("oh but is it right", 30.0)
    out = clean_segments([a, b, c], support=always)
    assert [round(s.start, 1) for s in out] == [10.0, 30.0]


def test_improbable_segment_is_dropped():
    s = seg("blah blah words", 5.0, avg_logprob=-2.0)
    for w in s.words:
        w.prob = 0.1
    assert clean_segments([s], support=always) == []
    s = seg("real words", 5.0, avg_logprob=-2.0)
    assert texts(clean_segments([s], support=always)) == ["real words"]


def test_split_at_pauses():
    ws = words("one two", 0.0) + words("three four", 5.0)
    parts = split_at_pauses(Segment(0.0, 5.6, ws), 1.2)
    assert [p.text for p in parts] == ["one two", "three four"]
    assert parts[1].start == 5.0


def test_output_is_time_ordered_and_monotonic():
    a = seg("first line here", 2.0)
    b = seg("second line", 1.0)
    b.words[-1].end = 2.4  # overlaps the next segment's first word
    out = clean_segments([a, b], support=always)
    starts = [w.start for s in out for w in s.words]
    ends = [w.end for s in out for w in s.words]
    assert starts == sorted(starts)
    assert all(e >= s for s, e in zip(starts, ends))
    assert all(s2 >= e1 for e1, s2 in zip(ends, starts[1:]))


def test_no_support_function_skips_vocal_checks():
    assert texts(clean_segments([seg("hello there", 1.0)], support=None)) == ["hello there"]


def test_normalize():
    assert normalize("I’ve  Been, THINKING!") == "i've been thinking"
    assert normalize("Café") == "cafe"


def test_hyphenated_words_are_rejoined():
    from overtone_vocals.textfilter import join_hyphenated

    ws = [Word(0.0, 0.3, "so", 0.9), Word(0.3, 0.6, "self", 0.8), Word(0.6, 1.0, "-aware.", 0.6),
          Word(1.0, 1.2, "-", 0.5), Word(3.0, 3.2, "-late", 0.5)]
    out = join_hyphenated(ws)
    assert [w.text for w in out] == ["so", "self-aware.", "-", "-late"]
    assert out[1].start == 0.3 and out[1].end == 1.0 and out[1].prob == pytest.approx(0.7)


# --------------------------------------------------------------------------- review fixes


@pytest.mark.parametrize("aside", ["(no, no, no)", "(no)", "(lately)", "(I can hear the music)", "(beat it)",
                                   "(oh, oh)", "(soft and slow)"])
def test_sung_asides_are_kept(aside):
    out = drop_annotations(words(f"I said {aside} to you"))
    assert " ".join(w.text for w in out) == f"I said {aside} to you"


@pytest.mark.parametrize("note", ["(no audio)", "(suspenseful music)", "(upbeat electronic music)", "(Chorus)",
                                  "(guitar solo)", "(soft piano music playing)", "(speaking in foreign language)",
                                  "(applause)", "[anything in brackets]"])
def test_sound_annotations_are_dropped(note):
    out = drop_annotations(words(f"hello {note} there"))
    assert [w.text for w in out] == ["hello", "there"]


def test_caption_credit_is_cut_from_the_phrase_on():
    out = clean_segments([seg("and I love you so. Thanks for watching!", 4.0)], support=always)
    assert texts(out) == ["and I love you so."]
    for credit in ["Untertitel der Amara.org-Community", "Sous-titres réalisés par la communauté d'Amara.org",
                   "Subtítulos realizados por la comunidad de Amara.org", "Untertitelung im Auftrag des ZDF, 2017",
                   "Продолжение следует...", "visit www.example.com", "Napisy stworzone przez społeczność"]:
        assert clean_segments([seg(credit, 4.0)], support=always) == [], credit
        assert is_never_lyrics(credit), credit
    # a real lyric that merely mentions watching is kept
    assert texts(clean_segments([seg("thank you for watching over me", 4.0)], support=always)) == \
        ["thank you for watching over me"]


def test_cjk_caption_credit_is_dropped():
    chars = [Word(1.0 + 0.2 * i, 1.15 + 0.2 * i, ch, 0.9, space=False) for i, ch in enumerate("ご視聴ありがとうございました")]
    assert clean_segments([Segment(1.0, 4.0, chars)], support=always) == []


def test_words_keep_whisper_spacing():
    from overtone_vocals.textfilter import join_words

    ja = [Word(0.0, 0.2, "君", 0.9, space=False), Word(0.2, 0.4, "の", 0.9, space=False),
          Word(0.4, 0.6, "名", 0.9, space=False), Word(0.6, 0.8, "は", 0.9, space=False)]
    assert join_words(ja) == "君の名は"
    assert join_words(ja[:2] + [Word(0.8, 1.0, "Baby", 0.9, space=True)]) == "君の Baby"
    # the spacing survives every clean-up step (annotations, hyphen joins, splits, the monotonic pass)
    out = clean_segments([Segment(0.0, 0.8, [Word(0.0, 0.1, "♪", 0.9, space=False)] + ja)], support=always)
    assert texts(out) == ["君の名は"]
    eng = words("oh") + [Word(0.3, 0.5, "-oh", 0.8, space=False), Word(0.6, 0.8, "yeah", 0.8)]
    assert texts(clean_segments([Segment(0.0, 0.8, eng)], support=always)) == ["oh-oh yeah"]
