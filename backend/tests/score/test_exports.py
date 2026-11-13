"""Exports: Standard MIDI File (round trip with mido), MusicXML (structure), ChordPro."""

from __future__ import annotations

import io
import os
import shutil
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path

import mido
import pytest

from overtone.schema import ChordEvent, LyricLine, LyricWord, MelodyNote, PartNote, Score, ScoreKey, Section
from overtone.score import to_chordpro, to_midi, to_musicxml
from overtone.score.grid import build_grid
from overtone.score.midi_export import chord_voicing, lead_in_ticks, tempo_events
from overtone.score.theory import parse_harte, parse_key, spell_chord
from overtone.score.timemap import TimeMap

from .conftest import CACHE


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #


def make_score(numerator=4, pickup=1, n_bars=6, spb=0.5, melody=(), chords=(), lyrics=(), sections=(),
               parts=None, key=("C", "major"), drift=0.0) -> Score:
    beats = [0.25]
    for i in range(pickup + n_bars * numerator - 1):
        beats.append(beats[-1] + spb * (1 + drift) ** i)
    downs = [b for i, b in enumerate(beats) if i >= pickup and (i - pickup) % numerator == 0]
    g = build_grid(beats, downs, beats[-1] + spb * 0.9)
    tm = TimeMap(g.bars, 480, g.time_signature)
    k = parse_key(*key)
    mel = []
    for tick, dur, midi, lyric in melody:
        mel.append(MelodyNote(tick=tick, dur=dur, midi=midi, start_s=tm.tick_to_seconds(tick),
                              end_s=tm.tick_to_seconds(tick + dur), lyric=lyric))
    ch = []
    for tick, dur, label in chords:
        sp = spell_chord(parse_harte(label), k)
        ch.append(ChordEvent(tick=tick, dur=dur, start_s=tm.tick_to_seconds(tick),
                             end_s=tm.tick_to_seconds(tick + dur), symbol=sp.symbol, root=sp.root,
                             quality=sp.quality, bass=sp.bass, simple=sp.simple))
    return Score(song_id="t", title="Test Song", duration_s=beats[-1], time_signature=g.time_signature,
                 tempo_bpm=g.tempo_bpm, key=ScoreKey(tonic=str(k.tonic), mode=k.mode, fifths=k.fifths),
                 bars=g.bars, sections=list(sections), chords=ch, melody=mel, lyrics=list(lyrics),
                 parts=parts or {})


def absolute(track) -> list[tuple[int, object]]:
    """(absolute tick, message) for a mido track."""
    out, t = [], 0
    for msg in track:
        t += msg.time
        out.append((t, msg))
    return out


class midi_beat_times:  # noqa: N801 - used like a dict: times[tick] -> seconds
    """MIDI seconds at any tick, integrated from a conductor track's tempo events."""

    def __init__(self, conductor):
        self.changes = [(t, m.tempo) for t, m in absolute(conductor) if m.type == "set_tempo"]

    def __getitem__(self, tick: int) -> float:
        sec, last_tick, tempo = 0.0, 0, 500000
        for t, new in self.changes:
            if t > tick:
                break
            sec += mido.tick2second(t - last_tick, 480, tempo)
            last_tick, tempo = t, new
        return sec + mido.tick2second(tick - last_tick, 480, tempo)


def parse_xml(text: str) -> ET.Element:
    assert text.startswith('<?xml version="1.0" encoding="UTF-8"')
    assert "<!DOCTYPE score-partwise PUBLIC \"-//Recordare//DTD MusicXML 4.0 Partwise//EN\"" in text
    return ET.fromstring(text)


def measure_lengths(root: ET.Element) -> list[int]:
    """Length of each measure in divisions, walking notes/backup/forward."""
    out = []
    for m in root.iter("measure"):
        pos = top = 0
        for el in m:
            if el.tag == "note" and el.find("chord") is None and el.find("grace") is None:
                pos += int(el.findtext("duration"))
            elif el.tag == "backup":
                pos -= int(el.findtext("duration"))
            elif el.tag == "forward":
                pos += int(el.findtext("duration"))
            top = max(top, pos)
        out.append(top)
    return out


def check_musicxml(score: Score) -> ET.Element:
    root = parse_xml(to_musicxml(score))
    assert root.get("version") == "4.0"
    measures = list(root.iter("measure"))
    assert len(measures) == len(score.bars)
    divisions = int(root.find(".//divisions").text)
    expected = [b.ticks * divisions // 480 for b in score.bars]
    assert measure_lengths(root) == expected
    for b, m in zip(score.bars, measures):
        assert (m.get("implicit") == "yes") == b.pickup
    # ties: every "start" is followed by a "stop" on the next note of the same pitch
    notes = [n for n in root.iter("note") if n.find("pitch") is not None]
    for a, b in zip(notes, notes[1:]):
        starts = [t.get("type") for t in a.findall("tie")]
        if "start" in starts:
            assert "stop" in [t.get("type") for t in b.findall("tie")]
            assert a.find("pitch/step").text == b.find("pitch/step").text
            assert a.findtext("pitch/octave") == b.findtext("pitch/octave")
    for n in root.iter("note"):  # every note and rest carries a type unless it is a whole-measure rest
        rest = n.find("rest")
        if rest is None or rest.get("measure") != "yes":
            assert n.find("type") is not None
    return root


# --------------------------------------------------------------------------- #
# MIDI
# --------------------------------------------------------------------------- #


def test_midi_roundtrip_tempo_map_and_tracks():
    score = make_score(drift=0.01, melody=[(0, 480, 67, "Hel-"), (480, 480, 69, "lo"), (960, 960, 71, "_"),
                                           (1920, 480, 72, "world")],
                       chords=[(480, 1920, "C:maj"), (2400, 1920, "G:7/3")],
                       sections=[Section(label="Verse", start_bar=0, end_bar=3, start_s=0, end_s=1),
                                 Section(label="Chorus", start_bar=3, end_bar=7, start_s=1, end_s=2)],
                       parts={"bass": [PartNote(tick=480, dur=480, midi=36, velocity=100, start_s=0, end_s=0)],
                              "weird": [PartNote(tick=0, dur=240, midi=60, velocity=50, start_s=0, end_s=0)]})
    data = to_midi(score)
    mid = mido.MidiFile(file=io.BytesIO(data), charset="utf-8")
    assert mid.type == 1 and mid.ticks_per_beat == 480
    names = [next(m.name for m in t if m.type == "track_name") for t in mid.tracks]
    assert names == ["Test Song", "Melody", "Chords", "Bass", "Weird"]
    conductor = mid.tracks[0]
    lead = lead_in_ticks(score)
    assert score.bars[0].start_s == 0.25 and lead == 1920  # 0.25 s of silence: one (fast) lead-in bar
    ts = [(m.numerator, m.denominator) for m in conductor if m.type == "time_signature"]
    assert ts == [(4, 4), (1, 4), (4, 4)]  # lead-in bar, pickup bar, then the meter
    assert [m.key for m in conductor if m.type == "key_signature"] == ["C"]
    assert [m.text for m in conductor if m.type == "marker"] == ["Verse", "Chorus"]
    # MIDI time is audio time: every beat within a few microseconds of its time in the audio.
    times = midi_beat_times(conductor)
    assert times[0] == 0.0 and times[lead] == pytest.approx(0.25, abs=5e-6)
    for bar in score.bars:
        for i, s in enumerate(bar.beats_s):
            assert times[lead + bar.tick + i * 480] == pytest.approx(s, abs=5e-6)
    marker_ticks = [t for t, m in absolute(conductor) if m.type == "marker"]
    assert marker_ticks == [lead + score.bars[0].tick, lead + score.bars[3].tick]
    # Melody notes and lyrics
    mel = mid.tracks[1]
    ons = [m for m in mel if m.type == "note_on" and m.velocity > 0]
    assert [m.note for m in ons] == [67, 69, 71, 72]
    assert [t for t, m in absolute(mel) if m.type == "note_on" and m.velocity > 0] == \
        [lead + n.tick for n in score.melody]
    assert [m.text for m in mel if m.type == "lyrics"] == ["Hel-", "lo", "world"]
    # Chords: block chords with the bass note an octave below
    chord_on = [m.note for m in mid.tracks[2] if m.type == "note_on" and m.velocity > 0]
    assert chord_on[:4] == [36, 48, 52, 55]  # C: bass C2 then C3 E3 G3
    assert chord_on[4] == 35 + 12 * 0 or chord_on[4] == 47  # G7/B: bass B
    assert [m.text for m in mid.tracks[2] if m.type == "text"] == ["C", "G7/B"]
    # Every note_on has a matching note_off on the same channel
    for t in mid.tracks[1:]:
        on = sum(1 for m in t if m.type == "note_on" and m.velocity > 0)
        off = sum(1 for m in t if m.type == "note_off" or (m.type == "note_on" and m.velocity == 0))
        assert on == off
    # Unknown part names get a free channel (never the drum channel); drums get channel 10 (index 9)
    weird_ch = {m.channel for m in mid.tracks[4] if hasattr(m, "channel")}
    assert 9 not in weird_ch and len(weird_ch) == 1
    drums = score.model_copy(update={"parts": {"drums": [PartNote(tick=0, dur=120, midi=36, velocity=100,
                                                                  start_s=0, end_s=0)]}})
    dmid = mido.MidiFile(file=io.BytesIO(to_midi(drums)), charset="utf-8")
    assert {m.channel for m in dmid.tracks[-1] if hasattr(m, "channel")} == {9}


def test_midi_minor_key_compound_meter_and_empty():
    score = make_score(numerator=6, pickup=0, n_bars=3, spb=0.33, key=("D#", "minor"))
    assert score.time_signature.denominator == 8
    mid = mido.MidiFile(file=io.BytesIO(to_midi(score)), charset="utf-8")
    c = mid.tracks[0]
    assert [(m.numerator, m.denominator) for m in c if m.type == "time_signature"] == [(6, 8)]
    assert [m.key for m in c if m.type == "key_signature"] == ["D#m"]
    assert len(mid.tracks) == 1  # nothing but the conductor


def test_tempo_events_error_diffusion():
    score = make_score(drift=0.003, n_bars=40)
    ev = tempo_events(score)
    lead = lead_in_ticks(score)
    tempos = dict(ev)
    total_us = tempos[0] * lead / 480  # the lead-in
    anchors = TimeMap(score.bars, 480, score.time_signature).anchors
    assert abs(total_us - anchors[0][1] * 1e6) <= 1.0
    tempo = None
    for (ta, _sa), (tb, sb) in zip(anchors, anchors[1:]):
        tempo = tempos.get(int(ta) + lead, tempo)
        total_us += tempo * (tb - ta) / 480
        assert abs(total_us - sb * 1e6) <= 1.0


def _grid_score(first_beat: float, spb: float = 0.5, n_beats: int = 17) -> Score:
    beats = [first_beat + i * spb for i in range(n_beats)]
    g = build_grid(beats, beats[::4], beats[-1] + spb)
    return Score(song_id="t", title="T", duration_s=beats[-1] + spb, time_signature=g.time_signature,
                 tempo_bpm=g.tempo_bpm, key=ScoreKey(tonic="C", mode="major", fifths=0), bars=g.bars,
                 melody=[MelodyNote(tick=0, dur=480, midi=60, start_s=0, end_s=0)])


def test_midi_lead_in_matches_the_audio():
    # No silence before bar 0: no lead-in, MIDI tick = score tick.
    score = _grid_score(0.0)
    assert lead_in_ticks(score) == 0
    mid = mido.MidiFile(file=io.BytesIO(to_midi(score)), charset="utf-8")
    assert [(m.numerator, m.denominator) for m in mid.tracks[0] if m.type == "time_signature"] == [(4, 4)]
    times = midi_beat_times(mid.tracks[0])
    assert times[480 * 5] == pytest.approx(2.5, abs=5e-6)
    # Long silence (9 s at 2 s per bar): whole bars at about the song's own tempo.
    score = _grid_score(9.0)
    assert lead_in_ticks(score) == 4 * 1920
    mid = mido.MidiFile(file=io.BytesIO(to_midi(score)), charset="utf-8")
    times = midi_beat_times(mid.tracks[0])
    assert times[4 * 1920] == pytest.approx(9.0, abs=5e-6)
    assert times[4 * 1920 + 480 * 7] == pytest.approx(12.5, abs=5e-6)
    note_on = next(t for t, m in absolute(mid.tracks[1]) if m.type == "note_on")
    assert note_on == 4 * 1920
    assert mid.length == pytest.approx(score.bars[-1].end_s, abs=1e-3)


def test_midi_grid_starting_before_the_audio_is_compressed():
    # A pickup the beat tracker missed can put bar 0 before 0 s; the first beat after
    # 0 s still lands on its audio time, and every later beat too.
    score = _grid_score(-0.2)
    assert score.bars[0].start_s == pytest.approx(-0.2)
    assert lead_in_ticks(score) == 0
    times = midi_beat_times(mido.MidiFile(file=io.BytesIO(to_midi(score)), charset="utf-8").tracks[0])
    assert times[0] == 0.0
    for k in range(1, 16):
        assert times[480 * k] == pytest.approx(-0.2 + 0.5 * k, abs=5e-6)


def test_chord_voicing():
    c = make_score(chords=[(0, 1920, "A:min7/b7")]).chords[0]
    assert c.symbol == "Am7/G"
    assert chord_voicing(c) == [43, 57, 60, 64, 67]


# --------------------------------------------------------------------------- #
# MusicXML
# --------------------------------------------------------------------------- #


def test_musicxml_lead_sheet_structure():
    melody = [
        (0, 480, 62, None),  # pickup
        (480, 720, 64, "Beau-"), (1200, 240, 65, "ti-"), (1440, 960, 67, "ful"),  # dotted quarter, 8th, half
        (2400, 240, 69, "and"), (2640, 480, 70, "slow-"), (3120, 240, 72, "ly"),  # syncopated quarter on the "and"
        (3360, 160, 71, "oh"), (3520, 160, 69, "_"), (3680, 160, 67, "_"),  # a triplet melisma
        (3840, 960, 66, "cross-"), (4800, 1440, 64, "ing"),  # crosses into the next bar: tie
    ]
    chords = [(0, 480, "N"), (480, 960, "C:maj"), (1440, 960, "A:min7"), (2400, 1200, "D:7/3"),
              (3600, 1200, "G:sus4(b7)"), (4800, 1920, "C:maj")]
    score = make_score(melody=melody, chords=chords, key=("G", "major"),
                       sections=[Section(label="Verse 1", start_bar=0, end_bar=2, start_s=0, end_s=1),
                                 Section(label="Chorus", start_bar=2, end_bar=7, start_s=1, end_s=2)])
    root = check_musicxml(score)
    measures = list(root.iter("measure"))
    assert [m.get("number") for m in measures[:3]] == ["0", "1", "2"]
    attrs = measures[0].find("attributes")
    assert attrs.findtext("key/fifths") == "1" and attrs.findtext("key/mode") == "major"
    assert attrs.findtext("time/beats") == "4" and attrs.findtext("time/beat-type") == "4"
    assert root.find(".//metronome/per-minute") is not None
    assert [r.text for r in root.iter("rehearsal")] == ["Verse 1", "Chorus"]
    # harmony: one per chord event, kinds and text as displayed
    harmonies = list(root.iter("harmony"))
    assert len(harmonies) == len(chords)
    assert [h.find("kind").get("text") for h in harmonies] == ["N.C.", "", "m7", "7", "7sus4", ""]
    assert harmonies[0].findtext("kind") == "none"
    assert harmonies[3].findtext("bass/bass-step") == "F" and harmonies[3].findtext("bass/bass-alter") == "1"
    assert harmonies[4].findtext("degree/degree-value") == "7"
    # D7/F# starts in the middle of the held "slow-" note? No: on "and"; G7sus4 starts during a triplet
    assert harmonies[4].find("offset") is not None
    # lyrics with syllabic
    syl = [(ly.findtext("syllabic"), ly.findtext("text")) for ly in root.iter("lyric") if ly.find("text") is not None]
    assert syl == [("begin", "Beau"), ("middle", "ti"), ("end", "ful"), ("single", "and"), ("begin", "slow"),
                   ("end", "ly"), ("single", "oh"), ("begin", "cross"), ("end", "ing")]
    extends = [ly.find("extend").get("type") for ly in root.iter("lyric") if ly.find("extend") is not None]
    assert extends == ["start", "continue", "continue"]
    # triplets: three notes with 3:2 time modification and a bracket
    trip = [n for n in root.iter("note") if n.find("time-modification") is not None]
    assert len(trip) == 3 and all(n.findtext("type") == "eighth" for n in trip)
    assert [t.get("type") for n in trip for t in n.findall("notations/tuplet")] == ["start", "stop"]
    # the note crossing the bar line is tied
    tied = [n for n in root.iter("note") if n.find("tie") is not None]
    assert len(tied) >= 2
    # F natural in G major gets an accidental; F# does not
    accs = [(n.findtext("pitch/step"), n.findtext("accidental"))
            for n in root.iter("note") if n.find("pitch") is not None]
    assert ("F", "natural") in accs
    assert ("F", None) in accs  # F# in G major needs no accidental
    # final barline
    assert measures[-1].find("barline/bar-style").text == "light-heavy"


def test_musicxml_harmony_suffixes_with_slashes():
    score = make_score(pickup=0, chords=[(0, 1920, "C:maj6(9)"), (1920, 1920, "C:maj6(9)/3"), (3840, 1920, "F:min/5")])
    assert [c.symbol for c in score.chords] == ["C6/9", "C6/9/E", "Fm/C"]
    root = check_musicxml(score)
    kinds = [(h.findtext("root/root-step"), h.find("kind").get("text"), h.findtext("kind"),
              h.findtext("bass/bass-step")) for h in root.iter("harmony")]
    assert kinds == [("C", "6/9", "major-sixth", None), ("C", "6/9", "major-sixth", "E"), ("F", "m", "minor", "C")]


def test_musicxml_rests_fill_every_measure_and_odd_meters():
    for numerator, pickup in ((3, 0), (5, 2), (7, 1), (6, 0), (2, 1)):
        spb = 0.3 if numerator == 6 else 0.5
        bar = numerator * (240 if numerator == 6 else 480)
        melody = [(pickup * 480 + 120, 360, 60, "a"), (pickup * 480 + bar + 600, bar, 62, "b")]
        score = make_score(numerator=numerator, pickup=pickup, n_bars=4, spb=spb, melody=melody)
        if numerator == 6:
            assert score.time_signature.denominator == 8
        check_musicxml(score)


def test_musicxml_empty_score_and_male_voice_clef():
    root = check_musicxml(make_score(melody=[], pickup=0))
    assert sum(1 for r in root.iter("rest") if r.get("measure") == "yes") == len(list(root.iter("measure")))
    root = check_musicxml(make_score(melody=[(480, 480, 50, None), (960, 480, 52, None)]))
    assert root.findtext(".//clef/clef-octave-change") == "-1"


def test_musicxml_defensive_odd_ticks():
    score = make_score(melody=[(480 + 7, 233, 60, None), (1440, 50, 62, None)], pickup=0)
    check_musicxml(score)


# --------------------------------------------------------------------------- #
# ChordPro
# --------------------------------------------------------------------------- #


def test_chordpro_sections_inline_chords_and_instrumental_lines():
    melody = [(1920 * 2 + 0, 480, 67, "Beau-"), (1920 * 2 + 480, 480, 69, "ti-"), (1920 * 2 + 960, 960, 71, "ful"),
              (1920 * 3, 960, 72, "day,"), (1920 * 3 + 960, 960, 71, "oh")]
    words = [LyricWord(text="Beautiful", start_s=0, end_s=0, tick=1920 * 2), LyricWord(text="day,", start_s=0,
                                                                                         end_s=0, tick=1920 * 3),
             LyricWord(text="oh", start_s=0, end_s=0, tick=1920 * 3 + 960)]
    lyrics = [LyricLine(start_s=0, end_s=1, text="Beautiful day, oh", words=words)]
    chords = [(0, 1920, "C:maj"), (1920, 1920, "G:maj/3"), (1920 * 2, 480, "A:min"), (1920 * 2 + 480, 1440, "F:maj"),
              (1920 * 3, 1920, "C:maj"), (1920 * 4, 1920, "G:7"), (1920 * 5, 3840, "E:min7")]
    sections = [Section(label="Intro", start_bar=0, end_bar=2, start_s=0, end_s=1),
                Section(label="Chorus", start_bar=2, end_bar=5, start_s=1, end_s=2),
                Section(label="Bridge", start_bar=5, end_bar=6, start_s=2, end_s=3),
                Section(label="Outro", start_bar=6, end_bar=7, start_s=3, end_s=4)]
    score = make_score(pickup=0, n_bars=7, melody=melody, chords=chords, lyrics=lyrics, sections=sections,
                       key=("C", "major"))
    text = to_chordpro(score)
    lines = text.splitlines()
    assert lines[:4] == ["{title: Test Song}", "{key: C}", "{tempo: 120}", "{time: 4/4}"]
    assert lines[5:8] == ["{start_of_verse: Intro}", "[C] [G/B]", "{end_of_verse}"]  # chord-only line
    i = lines.index("{start_of_chorus: Chorus}")
    # Am on "Beau", F on "ti" (a syllable inside the word), C on "day"; G7 comes a bar after the line.
    assert lines[i + 1:i + 4] == ["[Am]Beau[F]tiful [C]day, oh", "[G7]", "{end_of_chorus}"]
    i = lines.index("{start_of_bridge: Bridge}")
    assert lines[i + 1:i + 3] == ["[Em7]", "{end_of_bridge}"]
    i = lines.index("{start_of_verse: Outro}")
    assert lines[i + 1:i + 3] == ["[Em7]", "{end_of_verse}"]  # nothing changes: the chord still ringing
    assert text.endswith("\n")


def test_chordpro_without_sections_or_lyrics():
    score = make_score(pickup=0, chords=[(0, 1920, "E:min"), (1920, 3840, "C:maj7")], key=("G", "major"))
    text = to_chordpro(score)
    assert "{key: G}" in text
    assert "[Em] [Cmaj7]" in text
    assert "start_of" not in text
    minor = make_score(pickup=0, key=("A", "minor"))
    assert "{key: Am}" in to_chordpro(minor)


def test_chordpro_escapes_brackets_in_lyrics():
    words = [LyricWord(text="[oh]", start_s=0, end_s=0, tick=0)]
    score = make_score(pickup=0, melody=[(0, 480, 60, "[oh]")], chords=[(0, 1920, "C:maj")],
                       lyrics=[LyricLine(start_s=0, end_s=1, text="[oh]", words=words)])
    assert "[C](oh)" in to_chordpro(score)


def test_musicxml_validates_against_official_xsd():
    """Opt-in: set OVERTONE_MUSICXML_XSD to a local musicxml.xsd (MusicXML 4.0, with xml.xsd and
    xlink.xsd next to it and its imports pointing there). Tests never use the network."""
    xsd = os.environ.get("OVERTONE_MUSICXML_XSD")
    if not xsd or not Path(xsd).is_file() or shutil.which("xmllint") is None:
        pytest.skip("set OVERTONE_MUSICXML_XSD to validate against the MusicXML 4.0 schema")
    melody = [(0, 480, 62, None), (480, 720, 64, "Beau-"), (1200, 240, 65, "ti-"), (1440, 960, 67, "ful"),
              (2400, 240, 69, "and"), (2640, 480, 70, "slow-"), (3120, 240, 72, "ly"),
              (3360, 160, 71, "oh"), (3520, 160, 69, "_"), (3680, 160, 67, "_"), (3840, 960, 66, "cross-"),
              (4800, 1440, 64, "ing")]
    chords = [(0, 480, "N"), (480, 960, "C:maj"), (1440, 960, "A:min7"), (2400, 1200, "D:7/3"),
              (3600, 1200, "G:sus4(b7)"), (4800, 1920, "C:(1,3,5,b7,b9,#9)")]
    scores = [make_score(melody=melody, chords=chords, key=("G", "major")),
              make_score(numerator=6, pickup=0, spb=0.3, melody=[(0, 720, 60, "a"), (720, 720, 62, "b")]),
              make_score(melody=[(480 + 7, 233, 60, None)], pickup=0)]
    work = CACHE / "xsd-check"
    work.mkdir(parents=True, exist_ok=True)
    try:
        for i, score in enumerate(scores):
            f = work / f"case{i}.musicxml"
            f.write_text(to_musicxml(score))
            r = subprocess.run(["xmllint", "--noout", "--nonet", "--schema", xsd, str(f)],
                               capture_output=True, text=True, timeout=120)
            assert r.returncode == 0, r.stderr[-2000:]
    finally:
        shutil.rmtree(work, ignore_errors=True)


def test_musicxml_compound_meter_groups_by_dotted_quarters():
    # 6/8: a quarter from the 3rd to the 5th eighth crosses the middle of the bar, so it is
    # two tied eighths; a long note from the 2nd eighth is quarter + dotted quarter.
    melody = [(0, 240, 60, None), (240, 240, 62, None), (480, 480, 64, None), (960, 480, 65, None),
              (1440 + 240, 1440, 67, None)]
    score = make_score(numerator=6, pickup=0, n_bars=4, spb=0.3, melody=melody)
    assert (score.time_signature.numerator, score.time_signature.denominator) == (6, 8)
    root = check_musicxml(score)

    def bar(i):
        m = list(root.iter("measure"))[i]
        return [(n.findtext("pitch/step") or "r", n.findtext("type"), len(n.findall("dot")),
                 tuple(t.get("type") for t in n.findall("tie"))) for n in m.iter("note")]

    assert bar(0) == [("C", "eighth", 0, ()), ("D", "eighth", 0, ()), ("E", "eighth", 0, ("start",)),
                      ("E", "eighth", 0, ("stop",)), ("F", "quarter", 0, ())]
    assert bar(1) == [("r", "eighth", 0, ()), ("G", "quarter", 0, ("start",)), ("G", "quarter", 1, ("stop", "start"))]
    assert bar(2) == [("G", "eighth", 0, ("stop",)), ("r", "quarter", 0, ()), ("r", "quarter", 1, ())]
    # A whole-bar note is one dotted half; a one-eighth pickup lines up with the bar's end.
    score = make_score(numerator=6, pickup=1, n_bars=3, spb=0.3, melody=[(0, 240, 60, None), (240, 1440, 62, None)])
    root = check_musicxml(score)
    first = list(root.iter("measure"))[1]
    assert [(n.findtext("type"), len(n.findall("dot"))) for n in first.iter("note")] == [("half", 1)]


def _pickup_score() -> Score:
    melody = [(0, 480, 60, "Hel-"), (480, 480, 62, "lo"), (3600, 480, 64, "There's"), (4080, 240, 65, "some-"),
              (4320, 480, 67, "thing"), (4800, 960, 65, "in-"), (5760, 960, 64, "side")]
    words_a = [LyricWord(text="Hello", start_s=0, end_s=0, tick=0)]
    words_b = [LyricWord(text="There's", start_s=0, end_s=0, tick=3600),
               LyricWord(text="something", start_s=0, end_s=0, tick=4080),
               LyricWord(text="inside", start_s=0, end_s=0, tick=4800)]
    lyrics = [LyricLine(start_s=0, end_s=1, text="Hello", words=words_a),
              LyricLine(start_s=2, end_s=3, text="There's something inside", words=words_b)]
    chords = [(0, 1920, "C:maj"), (1920, 1920, "A:maj"), (3840, 3840, "F:maj")]
    score = make_score(pickup=0, n_bars=4, melody=melody, chords=chords, lyrics=lyrics)
    n = len(score.bars)
    return score.model_copy(update={"sections": [
        Section(label="Verse 1", start_bar=0, end_bar=2, start_s=0, end_s=1),
        Section(label="Chorus", start_bar=2, end_bar=n, start_s=1, end_s=2)]})


def test_chordpro_pickup_line_opens_its_section():
    # Real case (let_it_in): "There's" is sung half a beat before the chorus bar line. The
    # line belongs to the chorus, the chord in force goes on the pickup and the chorus's
    # first chord on the syllable after the bar line.
    lines = to_chordpro(_pickup_score()).splitlines()
    i = lines.index("{start_of_chorus: Chorus}")
    assert lines[i + 1] == "[A]There's [F]something inside"
    verse = lines[lines.index("{start_of_verse: Verse 1}"):i]
    assert not any("There's" in ln for ln in verse)


def test_chordpro_keeps_the_hyphens_of_hyphenated_words():
    melody = [(0, 240, 60, "Oh-"), (240, 240, 62, "oh-"), (480, 480, 64, "oh."), (960, 480, 65, "well-"),
              (1440, 480, 67, "known")]
    words = [LyricWord(text="Oh-oh-oh.", start_s=0, end_s=0, tick=0),
             LyricWord(text="well-known", start_s=0, end_s=0, tick=960)]
    score = make_score(pickup=0, n_bars=2, melody=melody, chords=[(0, 240, "C:maj"), (240, 3600, "G:maj")],
                       lyrics=[LyricLine(start_s=0, end_s=1, text="Oh-oh-oh. well-known", words=words)])
    assert "[C]Oh-[G]oh-oh. well-known" in to_chordpro(score).splitlines()


def test_chordpro_spaces_words_as_the_line_does():
    """A Chinese/Japanese line has no spaces between its words: the chart must not add any."""
    melody = [(0, 480, 60, "我"), (480, 480, 62, "爱"), (960, 960, 64, "你"), (1920, 480, 65, "I"),
              (2400, 480, 67, "do")]
    words = [LyricWord(text=t, start_s=0, end_s=0, tick=k)
             for t, k in (("我", 0), ("爱", 480), ("你", 960), ("I", 1920), ("do", 2400))]
    score = make_score(pickup=0, n_bars=2, melody=melody, chords=[(0, 960, "C:maj"), (960, 2880, "G:maj")],
                       lyrics=[LyricLine(start_s=0, end_s=1, text="我爱你 I do", words=words)])
    assert "[C]我爱[G]你 I do" in to_chordpro(score).splitlines()


def _marks(text: str) -> list[str]:
    import re

    return re.findall(r"\[([^\]]+)\]", text)


@pytest.mark.parametrize("opts,key,capo,marks", [
    ({}, "G", None, ["G", "D/F#", "Em7", "Cmaj7"]),
    ({"transpose": 2}, "A", None, ["A", "E/G#", "F#m7", "Dmaj7"]),
    ({"transpose": 3}, "Bb", None, ["Bb", "F/A", "Gm7", "Ebmaj7"]),
    ({"transpose": -1}, "F#", None, ["F#", "C#/E#", "D#m7", "Bmaj7"]),  # 6 sharps or 6 flats: G's side
    ({"capo": 2}, "G", 2, ["F", "C/E", "Dm7", "Bbmaj7"]),  # shapes, with the chart's shape names
    ({"transpose": 2, "capo": 2}, "A", 2, ["G", "D/F#", "Em7", "Cmaj7"]),
    ({"capo": 1}, "G", 1, ["F#", "C#/F", "Ebm7", "Bmaj7"]),
    ({"simple": True}, "G", None, ["G", "D", "Em", "C"]),
    ({"simple": True, "transpose": 3}, "Bb", None, ["Bb", "F", "Gm", "Eb"]),
])
def test_chordpro_as_shown(opts, key, capo, marks):
    melody = [(0, 960, 67, "Hel-"), (960, 960, 69, "lo")]
    words = [LyricWord(text="Hello", start_s=0, end_s=0, tick=0)]
    chords = [(0, 960, "G:maj"), (960, 960, "D:maj/3"), (1920, 960, "E:min7"), (2880, 960, "C:maj7")]
    score = make_score(pickup=0, n_bars=2, melody=melody, chords=chords, key=("G", "major"),
                       lyrics=[LyricLine(start_s=0, end_s=1, text="Hello", words=words)])
    text = to_chordpro(score, **opts)
    lines = text.splitlines()
    assert lines[1] == f"{{key: {key}}}"
    assert (f"{{capo: {capo}}}" in lines) is (capo is not None)
    assert _marks(text) == marks
    assert "Hel" in text and "lo" in text
    if not opts:
        assert text == to_chordpro(score, transpose=12)  # an octave is no change


def test_chordpro_as_shown_keeps_minor_keys_and_no_chord():
    from overtone.score.chordpro_export import transpose_key

    k = parse_key("A", "minor")
    assert str(transpose_key(k, 3).tonic) == "C" and transpose_key(k, 3).mode == "minor"
    assert str(transpose_key(k, -3).tonic) == "F#"
    assert str(transpose_key(parse_key("D", "minor"), 1).tonic) == "Eb"  # flat side kept on a tie-free move
    score = make_score(pickup=0, n_bars=2, chords=[(0, 1920, "N"), (1920, 1920, "A:min")], key=("A", "minor"))
    text = to_chordpro(score, transpose=2)
    assert "{key: Bm}" in text and _marks(text) == ["N.C.", "Bm"] and _marks(to_chordpro(score)) == ["N.C.", "Am"]
