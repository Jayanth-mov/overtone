"""MusicXML 4.0 lead sheet (score-partwise, one part: melody + chord symbols + lyrics).

Measure writer rules:

* every measure is filled exactly: gaps become rests, notes crossing a bar
  line are split and tied;
* inside a bar, note values are chosen by metric position: from a beat a note
  may span several beats (half, dotted quarter ...), off the beat it stops at
  the next beat (except the common 8th-quarter-8th syncopation);
* a beat holding 8th-note-triplet positions is written as a bracketed triplet;
* chord symbols are <harmony> elements before the note they start on (with an
  <offset> when they change in the middle of a held note; rests are split);
* lyrics carry syllabic begin/middle/end/single, and melismas ("_") an extend;
* a pickup bar is measure "0" with implicit="yes".
"""

from __future__ import annotations

import math
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from functools import reduce

from ..schema import Bar, ChordEvent, MelodyNote, Score
from .theory import NoteName, midi_to_name, parse_key, parse_note_name, quality_from_name
from .timemap import beat_ticks_for

_STRAIGHT = {2880: ("whole", 1), 1920: ("whole", 0), 1440: ("half", 1), 960: ("half", 0), 720: ("quarter", 1),
             480: ("quarter", 0), 360: ("eighth", 1), 240: ("eighth", 0), 180: ("16th", 1), 120: ("16th", 0),
             90: ("32nd", 1), 60: ("32nd", 0), 45: ("64th", 1), 30: ("64th", 0), 15: ("128th", 0)}
_TRIPLET = {320: "quarter", 160: "eighth", 80: "16th", 40: "32nd"}
_STRAIGHT_VALUES = sorted(_STRAIGHT, reverse=True)
_TRIPLET_VALUES = sorted(_TRIPLET, reverse=True)
_SHARP_ORDER = "FCGDAEB"
_DOCTYPE = ('<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" '
            '"http://www.musicxml.org/dtds/partwise.dtd">')


@dataclass
class _Item:
    start: int
    end: int
    note: MelodyNote | None = None  # None = rest
    note_index: int = -1
    tie_in: bool = False  # continues a note from the previous bar
    tie_out: bool = False  # continues into the next bar
    first: bool = True  # this item holds the note's onset (lyrics go here)


@dataclass
class _Piece:
    start: int
    dur: int
    item: _Item
    index_in_item: int
    count_in_item: int = 1
    triplet: bool = False
    tuplet: str | None = None  # "start" | "stop" | "start-stop"
    harmonies: list[tuple[ChordEvent, int]] = field(default_factory=list)  # (chord, offset ticks)


def _bar_items(bar: Bar, melody: list[MelodyNote], chords: list[ChordEvent]) -> list[_Item]:
    bt, be = bar.tick, bar.tick + bar.ticks
    items: list[_Item] = []
    cursor = bt
    for i, n in enumerate(melody):
        ne = n.tick + n.dur
        if ne <= bt or n.tick >= be:
            continue
        s, e = max(n.tick, bt, cursor), min(ne, be)
        if e <= s:
            continue
        if s > cursor:
            items.append(_Item(cursor, s))
        items.append(_Item(s, e, n, i, tie_in=n.tick < bt, tie_out=ne > be, first=n.tick >= bt))
        cursor = e
    if cursor < be:
        items.append(_Item(cursor, be))
    # Split rests where a chord changes, so the symbol sits on its own rest.
    cuts = sorted({c.tick for c in chords if bt < c.tick < be})
    out: list[_Item] = []
    for it in items:
        if it.note is None:
            points = [it.start] + [c for c in cuts if it.start < c < it.end] + [it.end]
            out.extend(_Item(a, b) for a, b in zip(points, points[1:]))
        else:
            out.append(it)
    return out


def _triplet_beats(bar: Bar, items: list[_Item], beat: int) -> set[int]:
    if beat != 480:
        return set()
    beats = set()
    for it in items:
        for t in (it.start, it.end):
            off = (t - bar.tick) % beat
            if off and off % 120 != 0 and off % 80 == 0:
                beats.add((t - bar.tick) // beat)
    return beats


def _largest(values: list[int], limit: int) -> int | None:
    return next((v for v in values if v <= limit), None)


_DOTTED_GROUP_VALUES = [v for v in _STRAIGHT_VALUES if v % 720 == 0]  # dotted whole, half, quarter


def _decompose_compound(it: _Item, bar: Bar, group: int, full_bar: int) -> list[tuple[int, int, bool]]:
    """Compound meters (6/8, 9/8, 12/8): notes are grouped by the dotted-quarter pulse.
    From a group start a note may fill whole groups (dotted quarter, dotted half, dotted
    whole); otherwise it stops at the next group line ("eighth + quarter", never a
    quarter across the middle of a 6/8 bar). A pickup is aligned to the end of a bar."""
    be = bar.tick + bar.ticks
    origin = be - full_bar if bar.pickup else bar.tick  # where the (virtual) bar starts
    pieces: list[tuple[int, int, bool]] = []
    p = it.start
    while p < it.end:
        rel = p - origin
        if rel % group:
            group_end = min(origin + (rel // group + 1) * group, be)
            limit = min(it.end, group_end) - p
            v = _largest(_STRAIGHT_VALUES, limit) or limit
        else:
            limit = min(it.end, be) - p
            v = (_largest(_DOTTED_GROUP_VALUES, limit) if limit >= group else None) \
                or _largest(_STRAIGHT_VALUES, limit) or limit
        pieces.append((p, v, False))
        p += v
    return pieces


def _decompose(it: _Item, bar: Bar, beat: int, triplets: set[int]) -> list[tuple[int, int, bool]]:
    """Split an item into notatable (start, duration, is_triplet) pieces."""
    bt, be = bar.tick, bar.tick + bar.ticks
    pieces: list[tuple[int, int, bool]] = []
    p = it.start
    while p < it.end:
        rel = p - bt
        k = rel // beat
        beat_start = bt + k * beat
        beat_end = min(beat_start + beat, be)
        if k in triplets:
            limit = min(it.end, beat_end) - p
            v = _largest(_TRIPLET_VALUES, limit)
            if v is not None and (p - beat_start) % 40 == 0 and (p + v - beat_start) % 40 == 0:
                pieces.append((p, v, True))
                p += v
                continue
            v = _largest(_STRAIGHT_VALUES, limit) or limit
        elif rel % beat:
            limit = min(it.end, beat_end) - p
            # 8th-quarter-8th: an 8th on the "and" may continue as a quarter over the beat.
            nxt = k + 1
            if (p - beat_start == beat // 2 and it.end - p >= beat and beat_start + 2 * beat <= be
                    and nxt not in triplets and beat == 480):
                limit = beat
            v = _largest(_STRAIGHT_VALUES, limit) or limit
        else:
            next_trip = min((bt + j * beat for j in triplets if j > k), default=be)
            limit = min(it.end, be, next_trip) - p
            v = _largest(_STRAIGHT_VALUES, limit) or limit
        pieces.append((p, v, False))
        p += v
    return pieces


def _syllabics(melody: list[MelodyNote]) -> dict[int, tuple[str, str, bool]]:
    """note index -> (syllabic, text, extend) for notes with a syllable; '_' notes -> ('extend', ...)."""
    out: dict[int, tuple[str, str, bool]] = {}
    in_word = False
    last_syllable: int | None = None
    for i, n in enumerate(melody):
        lyr = (n.lyric or "").strip()
        if not lyr:
            continue
        if lyr == "_":
            if last_syllable is not None:
                syl, text, _ = out[last_syllable]
                out[last_syllable] = (syl, text, True)
                out[i] = ("extend", "", False)
            continue
        cont = len(lyr) > 1 and lyr.endswith("-")
        text = lyr[:-1] if cont else lyr
        if in_word:
            syl = "middle" if cont else "end"
        else:
            syl = "begin" if cont else "single"
        out[i] = (syl, text, False)
        last_syllable = i
        in_word = cont
    return out


def _key_alters(fifths: int) -> dict[str, int]:
    alters = {letter: 0 for letter in "CDEFGAB"}
    if fifths > 0:
        for letter in _SHARP_ORDER[:fifths]:
            alters[letter] = 1
    elif fifths < 0:
        for letter in _SHARP_ORDER[::-1][: -fifths]:
            alters[letter] = -1
    return alters


def _sub(parent: ET.Element, tag: str, value: str | int | None = None, /, **attrib: str) -> ET.Element:
    el = ET.SubElement(parent, tag, attrib)
    if value is not None:
        el.text = str(value)
    return el


def _harmony(parent: ET.Element, chord: ChordEvent, offset_div: int) -> None:
    h = _sub(parent, "harmony")
    root = parse_note_name(chord.root) if chord.root else None
    if root is None or chord.root is None:
        r = _sub(h, "root")
        _sub(r, "root-step", "C", text="")
        _sub(h, "kind", "none", text="N.C.")
    else:
        r = _sub(h, "root")
        _sub(r, "root-step", root.letter)
        if root.alter:
            _sub(r, "root-alter", root.alter)
        quality = quality_from_name(chord.quality)
        body = chord.symbol
        if chord.bass and body.endswith("/" + chord.bass):
            body = body[: -len(chord.bass) - 1]  # "C6/9/E" -> "C6/9": the bass has its own element
        suffix = body[len(chord.root):] if body.startswith(chord.root) else body
        kind = quality.mxl_kind if quality else "other"
        _sub(h, "kind", kind, text=suffix)
        bass = parse_note_name(chord.bass) if chord.bass else None
        if bass is not None:
            b = _sub(h, "bass")
            _sub(b, "bass-step", bass.letter)
            if bass.alter:
                _sub(b, "bass-alter", bass.alter)
        if quality:
            for value, alter, dtype in quality.mxl_degrees:
                d = _sub(h, "degree", **{"print-object": "no"})
                _sub(d, "degree-value", value)
                _sub(d, "degree-alter", alter)
                _sub(d, "degree-type", dtype)
    if offset_div:
        _sub(h, "offset", offset_div)


def to_musicxml(score: Score) -> str:
    beat = beat_ticks_for(score.ppq, score.time_signature)
    key = parse_key(score.key.tonic, score.key.mode) or parse_key("C", "major")
    assert key is not None
    melody = sorted(score.melody, key=lambda n: n.tick)
    chords = sorted(score.chords, key=lambda c: c.tick)
    bars = score.bars

    ts = score.time_signature
    compound = ts.denominator == 8 and ts.numerator % 3 == 0 and ts.numerator >= 6
    full_bar = ts.numerator * beat

    # Pass 1: pieces per bar.
    layout: list[list[_Piece]] = []
    for bar in bars:
        items = _bar_items(bar, melody, chords)
        trip = _triplet_beats(bar, items, beat)
        pieces: list[_Piece] = []
        for it in items:
            parts = (_decompose_compound(it, bar, 3 * beat, full_bar) if compound
                     else _decompose(it, bar, beat, trip))
            for k, (s, d, is_trip) in enumerate(parts):
                pieces.append(_Piece(s, d, it, k, len(parts), is_trip))
        # Tuplet brackets: first and last triplet piece of each triplet beat.
        by_beat: dict[int, list[_Piece]] = {}
        for pc in pieces:
            if pc.triplet:
                by_beat.setdefault((pc.start - bar.tick) // beat, []).append(pc)
        for group in by_beat.values():
            if len(group) == 1:
                group[0].tuplet = "start-stop"
            else:
                group[0].tuplet, group[-1].tuplet = "start", "stop"
        for c in chords:
            if bar.tick <= c.tick < bar.tick + bar.ticks:
                host = next((pc for pc in pieces if pc.start <= c.tick < pc.start + pc.dur), None)
                if host is not None:
                    host.harmonies.append((c, c.tick - host.start))
        layout.append(pieces)

    values = [480] + [b.ticks for b in bars] + [pc.dur for ps in layout for pc in ps] + \
             [off for ps in layout for pc in ps for _, off in pc.harmonies if off]
    unit = reduce(math.gcd, values)
    divisions = 480 // unit if 480 % unit == 0 else 480

    def div(ticks: int) -> int:
        return ticks * divisions // 480

    syllabics = _syllabics(melody)
    clef_octave = -1 if melody and sorted(n.midi for n in melody)[len(melody) // 2] < 62 else 0
    section_starts = {s.start_bar: s.label for s in score.sections}
    section_ends = {s.end_bar - 1 for s in score.sections[:-1]}
    has_pickup = bool(bars) and bars[0].pickup

    root = ET.Element("score-partwise", version="4.0")
    work = _sub(root, "work")
    _sub(work, "work-title", score.title or "Untitled")
    ident = _sub(root, "identification")
    enc = _sub(ident, "encoding")
    _sub(enc, "software", "Overtone")
    part_list = _sub(root, "part-list")
    sp = _sub(part_list, "score-part", id="P1")
    _sub(sp, "part-name", "Voice")
    part = _sub(root, "part", id="P1")

    key_alter = _key_alters(max(-7, min(7, score.key.fifths)))
    for bi, (bar, pieces) in enumerate(zip(bars, layout)):
        number = bar.index if has_pickup else bar.index + 1
        attrs = {"number": str(number)}
        if bar.pickup:
            attrs["implicit"] = "yes"
        m = _sub(part, "measure", **attrs)
        if bi == 0:
            attributes = _sub(m, "attributes")
            _sub(attributes, "divisions", divisions)
            key_el = _sub(attributes, "key")
            _sub(key_el, "fifths", max(-7, min(7, score.key.fifths)))
            _sub(key_el, "mode", score.key.mode)
            time_el = _sub(attributes, "time")
            _sub(time_el, "beats", score.time_signature.numerator)
            _sub(time_el, "beat-type", score.time_signature.denominator)
            clef = _sub(attributes, "clef")
            _sub(clef, "sign", "G")
            _sub(clef, "line", 2)
            if clef_octave:
                _sub(clef, "clef-octave-change", clef_octave)
            tempo_dir = _sub(m, "direction", placement="above")
            met = _sub(_sub(tempo_dir, "direction-type"), "metronome")
            unit_name = {2: "half", 4: "quarter", 8: "eighth", 16: "16th"}.get(score.time_signature.denominator,
                                                                               "quarter")
            _sub(met, "beat-unit", unit_name)
            _sub(met, "per-minute", f"{score.tempo_bpm:g}")
            _sub(tempo_dir, "sound", tempo=f"{score.tempo_bpm * beat / 480:.2f}".rstrip("0").rstrip("."))
        if bi in section_starts:
            rehearsal_dir = _sub(m, "direction", placement="above")
            _sub(_sub(rehearsal_dir, "direction-type"), "rehearsal", section_starts[bi])

        whole_rest = (len(pieces) == 1 and pieces[0].item.note is None and not bar.pickup
                      and pieces[0].dur == bar.ticks and all(off == 0 for _, off in pieces[0].harmonies))
        state: dict[tuple[str, int], int] = {}
        for pc in pieces:
            for chord, off in pc.harmonies:
                _harmony(m, chord, div(off))
            n_el = _sub(m, "note")
            it = pc.item
            if it.note is None:
                if whole_rest:
                    _sub(n_el, "rest", measure="yes")
                    _sub(n_el, "duration", div(pc.dur))
                    _sub(n_el, "voice", 1)
                    continue
                _sub(n_el, "rest")
                _sub(n_el, "duration", div(pc.dur))
                _sub(n_el, "voice", 1)
                _note_type(n_el, pc)
                _tuplet_notations(n_el, pc, [])
                continue
            name, octave = midi_to_name(it.note.midi, key)
            p = _sub(n_el, "pitch")
            _sub(p, "step", name.letter)
            if name.alter:
                _sub(p, "alter", name.alter)
            _sub(p, "octave", octave)
            _sub(n_el, "duration", div(pc.dur))
            tie_stop = pc.index_in_item > 0 or it.tie_in
            tie_start = pc.index_in_item < pc.count_in_item - 1 or it.tie_out
            if tie_stop:
                _sub(n_el, "tie", type="stop")
            if tie_start:
                _sub(n_el, "tie", type="start")
            _sub(n_el, "voice", 1)
            _note_type(n_el, pc)
            acc = _accidental(name, octave, key_alter, state, continuing=tie_stop)
            if acc:
                # <accidental> comes after <dot> and before <time-modification>.
                n_el.insert(_index_after(n_el, ("type", "dot")), _make("accidental", acc))
            tied = [t for t, on in (("stop", tie_stop), ("start", tie_start)) if on]
            _tuplet_notations(n_el, pc, tied)
            if it.first and pc.index_in_item == 0 and it.note_index in syllabics:
                syl, text, extend = syllabics[it.note_index]
                ly = _sub(n_el, "lyric", number="1")
                if syl == "extend":
                    _sub(ly, "extend", type="continue")
                else:
                    _sub(ly, "syllabic", syl)
                    _sub(ly, "text", text)
                    if extend:
                        _sub(ly, "extend", type="start")
        if bi == len(bars) - 1:
            bl = _sub(m, "barline", location="right")
            _sub(bl, "bar-style", "light-heavy")
        elif bi in section_ends:
            bl = _sub(m, "barline", location="right")
            _sub(bl, "bar-style", "light-light")

    ET.indent(root, space="  ")
    body = ET.tostring(root, encoding="unicode")
    return f'<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n{_DOCTYPE}\n{body}\n'


def _make(tag: str, text: str) -> ET.Element:
    el = ET.Element(tag)
    el.text = text
    return el


def _index_after(el: ET.Element, tags: tuple[str, ...]) -> int:
    idx = 0
    for i, child in enumerate(list(el)):
        if child.tag in tags:
            idx = i + 1
    return idx


def _note_type(n_el: ET.Element, pc: _Piece) -> None:
    if pc.triplet:
        _sub(n_el, "type", _TRIPLET[pc.dur])
        tm = _sub(n_el, "time-modification")
        _sub(tm, "actual-notes", 3)
        _sub(tm, "normal-notes", 2)
        return
    typ, dots = _STRAIGHT.get(pc.dur, ("128th", 0))
    _sub(n_el, "type", typ)
    for _ in range(dots):
        _sub(n_el, "dot")


def _tuplet_notations(n_el: ET.Element, pc: _Piece, tied: list[str]) -> None:
    if not tied and not pc.tuplet:
        return
    nots = _sub(n_el, "notations")
    for t in tied:
        _sub(nots, "tied", type=t)
    if pc.tuplet in ("start", "start-stop"):
        _sub(nots, "tuplet", type="start", bracket="yes")
    if pc.tuplet in ("stop", "start-stop"):
        _sub(nots, "tuplet", type="stop")


_ACCIDENTAL_NAMES = {-2: "flat-flat", -1: "flat", 0: "natural", 1: "sharp", 2: "double-sharp"}


def _accidental(name: NoteName, octave: int, key_alter: dict[str, int], state: dict[tuple[str, int], int],
                continuing: bool) -> str | None:
    """Accidental to print for this note, tracking alterations within the measure."""
    current = state.get((name.letter, octave), key_alter[name.letter])
    if continuing:
        return None
    state[(name.letter, octave)] = name.alter
    if name.alter == current:
        return None
    return _ACCIDENTAL_NAMES[name.alter]


__all__ = ["to_musicxml"]
