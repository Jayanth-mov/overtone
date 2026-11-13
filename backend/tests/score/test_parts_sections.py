"""Parts (quantized, bass monophonic) and sections (snapping, contiguity, labels)."""

from __future__ import annotations

from overtone.schema import ChordEvent, MelodyNote, NotesFile, SectionsFile, TimeSignature
from overtone.score.grid import build_grid
from overtone.score.parts import build_part
from overtone.score.sections import build_sections, label_sections, snap_sections
from overtone.score.timemap import TimeMap

from .synth import tool

SPB = 0.5


def grid(n_beats=128):
    beats = [i * SPB for i in range(n_beats)]
    g = build_grid(beats, beats[::4], n_beats * SPB)
    return g, TimeMap(g.bars, 480, TimeSignature())


def nf(notes, part="bass") -> NotesFile:
    return NotesFile(tool=tool("notes"), part=part, notes=[
        {"start": a, "end": b, "midi": m, "velocity": v} for a, b, m, v in notes], pedal=[])


def test_bass_is_monophonic():
    g, tm = grid()
    b = SPB  # seconds per beat
    notes = [(0 * b, 0.95 * b, 40, 100), (0.02 * b, 0.94 * b, 52, 60),  # octave above at once: lowest wins
             (1 * b, 1.9 * b, 43, 30), (1 * b, 1.9 * b, 55, 110),  # quiet low ghost under a loud note: loud wins
             (2 * b, 3.4 * b, 45, 90), (3 * b, 3.9 * b, 47, 90),  # overlap: the first is cut at the next onset
             (4 * b, 4 * b + 0.01, 40, 90)]  # too short
    out, stats = build_part(nf(notes), tm, 480, monophonic=True)
    assert [(n.tick, n.dur, n.midi) for n in out] == [(0, 480, 40), (480, 480, 55), (960, 480, 45), (1440, 480, 47)]
    assert stats.too_short == 1
    for x, y in zip(out, out[1:]):
        assert x.tick + x.dur <= y.tick


def test_polyphonic_part_keeps_chords_but_not_self_overlaps():
    g, tm = grid()
    notes = [(0.0, 1.95, 60, 80), (0.0, 1.95, 64, 80), (0.0, 1.95, 67, 80),
             (1.0, 1.5, 60, 90),  # re-strike of a sounding pitch: the first one is cut
             (1.0, 1.4, 60, 50)]  # duplicate onset: merged
    out, _ = build_part(nf(notes, "piano"), tm, 480, monophonic=False)
    assert sorted((n.tick, n.dur, n.midi, n.velocity) for n in out) == [
        (0, 960, 60, 80), (0, 1920, 64, 80), (0, 1920, 67, 80), (960, 480, 60, 90)]


def test_part_velocity_and_garbage():
    g, tm = grid()
    out, stats = build_part(nf([(0.0, 0.5, 60, 0), (1.0, 0.5, 60, 80), (float("nan"), 1.0, 60, 80),
                                (2.0, 2.5, 120, 127)], "guitar"), tm, 480, monophonic=False)
    assert [(n.tick, n.velocity) for n in out] == [(0, 1), (1920, 127)]
    assert stats.raw == 2


def _sections(spans):
    return SectionsFile(tool=tool("rhythm"), sections=[{"start": a, "end": b, "label": lb} for a, b, lb in spans])


def test_sections_snap_and_cover_all_bars():
    g, _ = grid(64)  # 16 bars of 2 s
    secs = snap_sections(_sections([(0.3, 7.9, "x"), (7.9, 8.6, "y"), (8.6, 19.2, "z"), (19.2, 33.0, "w")]), g.bars)
    assert [(s.start_bar, s.end_bar, s.raw) for s in secs] == [(0, 4, "x"), (4, 10, "z"), (10, 16, "w")]
    out = build_sections(secs, g.bars, [], [], [], 480, have_lyrics=False)
    assert [(s.start_bar, s.end_bar) for s in out] == [(0, 4), (4, 10), (10, 16)]
    assert out[0].start_s == g.bars[0].start_s and out[-1].end_s == g.bars[-1].end_s
    assert [s.label for s in out] == ["A", "B", "C"]
    assert snap_sections(None, g.bars) == []


def _chords(g, per_bar: list[str]) -> list[ChordEvent]:
    out = []
    for i, sym in enumerate(per_bar):
        b = g.bars[i]
        out.append(ChordEvent(tick=b.tick, dur=b.ticks, start_s=b.start_s, end_s=b.end_s, symbol=sym, root=sym[0],
                              quality="maj", bass=None, simple=sym, confidence=1.0))
    return out


def _melody_in(g, bars: list[int]) -> list[MelodyNote]:
    out = []
    for b in bars:
        for k in range(4):
            t = g.bars[b].tick + k * 480
            out.append(MelodyNote(tick=t, dur=480, midi=60, start_s=0, end_s=0))
    return out


def test_functional_labels_from_repetition_and_lyrics():
    g, _ = grid(4 * 26)
    # Intro 2, V 4, C 4, V 4, C 4, Bridge 2, C 4, Outro 2  (26 bars)
    layout = [("i", 2), ("v", 4), ("c", 4), ("v", 4), ("c", 4), ("b", 2), ("c", 4), ("o", 2)]
    spans, bar = [], 0
    for lb, n in layout:
        spans.append((g.bars[bar].start_s, g.bars[bar + n - 1].end_s, lb))
        bar += n
    secs = snap_sections(_sections(spans), g.bars)
    # anonymise the tool labels: cluster ids only
    ids = {"i": "0", "v": "1", "c": "2", "b": "3", "o": "4"}
    for s in secs:
        s.raw = ids[s.raw]
    vocal_bars = [b for b in range(2, 24)]
    melody = _melody_in(g, vocal_bars)
    words = []
    chorus_words = "sing it loud tonight all night long".split()
    verse_words = [["walking", "down", "the", "road"], ["running", "through", "a", "town"]]
    v = 0
    bar = 0
    for lb, n in layout:
        for k in range(n):
            t = g.bars[bar + k].tick
            if lb == "c":
                words += [(t + j * 480, w) for j, w in enumerate(chorus_words[:4])]
            elif lb == "v":
                words += [(t + j * 480, w) for j, w in enumerate(verse_words[v % 2])]
            elif lb == "b":
                words += [(t, "city"), (t + 960, "lights")]
        if lb == "v":
            v += 1
        bar += n
    chords = _chords(g, ["C"] * 26)
    out = build_sections(secs, g.bars, chords, melody, words, 480, have_lyrics=True)
    assert [s.label for s in out] == ["Intro", "Verse 1", "Chorus", "Verse 2", "Chorus", "Bridge", "Chorus", "Outro"]


def test_tool_labels_used_when_functional():
    g, _ = grid(64)
    secs = snap_sections(_sections([(0, 8, "intro"), (8, 16, "verse"), (16, 24, "chorus"), (24, 32, "verse 2"),
                                    (32, 64, "OUTRO")]), g.bars)
    out = build_sections(secs, g.bars, [], [], [], 480, have_lyrics=False)
    assert [s.label for s in out] == ["Intro", "Verse 1", "Chorus", "Verse 2", "Outro"]


def test_letters_without_vocal_evidence_or_repetition():
    g, _ = grid(64)
    spans = [(0, 8, "0"), (8, 16, "1"), (16, 24, "0"), (24, 32, "2")]
    secs = snap_sections(_sections(spans), g.bars)
    out = build_sections(secs, g.bars, [], [], [], 480, have_lyrics=False)
    assert [s.label for s in out] == ["A", "B", "A", "C"]
    # vocals but nothing repeats: still letters
    secs = snap_sections(_sections([(0, 8, "0"), (8, 16, "1"), (16, 32, "2")]), g.bars)
    out = build_sections(secs, g.bars, [], _melody_in(g, list(range(16))), [], 480, have_lyrics=False)
    assert [s.label for s in out] == ["A", "B", "C"]


def test_chord_based_clusters_when_tool_labels_are_useless():
    g, _ = grid(64)
    spans = [(0, 8, "s"), (8, 16, "s"), (16, 24, "s"), (24, 32, "s")]
    secs = snap_sections(_sections(spans), g.bars)
    chords = _chords(g, ["C", "G", "A", "F"] * 2 + ["D", "D", "E", "E"] + ["C", "G", "A", "F"] + ["C"] * 0)
    out = build_sections(secs, g.bars, chords, [], [], 480, have_lyrics=False)
    assert [s.label for s in out] == ["A", "A", "B", "A"]


def test_consecutive_instrumental_sections_merge():
    g, _ = grid(64)
    spans = [(0, 4, "x"), (4, 8, "y"), (8, 16, "v"), (16, 24, "c"), (24, 32, "v"), (32, 40, "c")]
    melody = _melody_in(g, list(range(4, 16)))
    out = build_sections(snap_sections(_sections(spans), g.bars), g.bars, [], melody, [], 480, have_lyrics=False)
    assert [s.label for s in out] == ["Intro", "Verse 1", "Chorus", "Verse 2", "Chorus"]
    assert (out[0].start_bar, out[0].end_bar) == (0, 4)
    secs = snap_sections(_sections(spans), g.bars)
    assert label_sections(secs, have_vocals=False, have_lyrics=False) == ["A", "B", "C", "D", "C", "D"]


def _song_sections(layout: list[tuple[str, str | None]], bars_per_section: int = 4):
    """Sections from (segmenter label, lyrics or None for instrumental), each the same length."""
    n_bars = len(layout) * bars_per_section
    g, _ = grid(4 * n_bars)
    spans, words, vocal_bars = [], [], []
    for k, (raw, text) in enumerate(layout):
        b0 = k * bars_per_section
        spans.append((g.bars[b0].start_s, g.bars[b0 + bars_per_section - 1].end_s, raw))
        if text:
            vocal_bars += range(b0, b0 + bars_per_section)
            t0 = g.bars[b0].tick
            words += [(t0 + j * 240, w) for j, w in enumerate(text.split())]
    secs = snap_sections(_sections(spans), g.bars)
    out = build_sections(secs, g.bars, [], _melody_in(g, vocal_bars), words, 480, have_lyrics=True)
    return [(s.label, s.start_bar // bars_per_section, s.end_bar // bars_per_section) for s in out]


V1A = "it starts with an itch and a tingle and then it builds and expands"
V1B = "i scratch till my fingers go numb but my skin never bleeds"
CHA = "there's something that lives inside me i promise i never let it end"
CHB = "it grows and divides inside me it's making a home beneath my skin"


def test_labels_for_a_song_whose_verse_comes_back_verbatim():
    # Real case (let_it_in): verse halves A/B, chorus halves C C (6 occurrences), and the
    # first verse sung again at the end. The reprised verse must not win "Chorus", and
    # the repeated C cluster must not be called "Bridge".
    layout = [("A", V1A), ("B", V1B), ("C", CHA), ("C", CHB), ("D", None),
              ("B", "the seeds have been buried deeply the roots are in place"),
              ("B", "i've taken it all for granted but now it's too late"),
              ("C", CHA), ("C", CHB), ("D", None), ("E", None), ("F", None),
              ("A", V1A), ("B", V1B), ("C", CHA), ("C", CHB), ("G", None)]
    assert _song_sections(layout) == [
        ("Verse 1", 0, 2), ("Chorus", 2, 4), ("Instrumental", 4, 5), ("Verse 2", 5, 7), ("Chorus", 7, 9),
        ("Instrumental", 9, 12), ("Verse 3", 12, 14), ("Chorus", 14, 16), ("Outro", 16, 17)]


def test_labels_for_one_off_segments_between_choruses():
    # Real case (is_it_right): the segmenter gives verse 2 new labels (E, F); one-off sung
    # sections before the second chorus are verse material, after it a bridge.
    chorus = "i've been thinking about you lately that's a massive understatement baby"
    bridge = "i don't know but i know how it feels to me maybe you're just playing games"
    layout = [("A", None), ("B", None), ("C", "late night staying up massaging you can i express"),
              ("D", chorus), ("E", "finally figured it out i got my head around it"),
              ("F", "of falling for someone who's out of reach it's unrealistic"), ("D", chorus),
              ("G", bridge), ("H", bridge), ("I", None), ("D", chorus), ("D", chorus)]
    assert _song_sections(layout) == [
        ("Intro", 0, 2), ("Verse 1", 2, 3), ("Chorus", 3, 4), ("Verse 2", 4, 6), ("Chorus", 6, 7),
        ("Bridge", 7, 9), ("Instrumental", 9, 10), ("Chorus", 10, 12)]


def test_letters_never_merge_so_aaba_stays_visible():
    g, _ = grid(64)
    spans = [(0, 8, "s"), (8, 16, "s"), (16, 24, "s"), (24, 32, "s")]
    secs = snap_sections(_sections(spans), g.bars)
    chords = _chords(g, ["C", "G", "A", "F"] * 2 + ["D", "D", "E", "E"] + ["C", "G", "A", "F"])
    out = build_sections(secs, g.bars, chords, [], [], 480, have_lyrics=False)
    assert [(s.label, s.start_bar, s.end_bar) for s in out] == [("A", 0, 4), ("A", 4, 8), ("B", 8, 12), ("A", 12, 16)]
