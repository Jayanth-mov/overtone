"""Standard MIDI File export (type 1, 480 ticks per quarter, the score's tick unit).

Tracks: a conductor track (title, time and key signatures, one tempo event per
beat reproducing the score's tempo map, section markers), the melody with
lyric meta events, the chords as block chords (with chord-symbol text events),
and one track per transcribed part.

**MIDI time is audio time**, so the file lines up with the song when both are
dropped into a DAW at 0:00. The tempo events are chosen with error diffusion so
every beat lands within a microsecond of its time in ``audio.wav``:

* silence before bar 0 (``bars[0].start_s > 0``) becomes a lead-in of whole bars
  in the song's meter at the tempo that fills it, so MIDI tick ``lead + t`` is
  score tick ``t`` and the DAW's bar lines stay on the music's bar lines;
* a grid that starts before the audio (``bars[0].start_s < 0``, a pickup the
  beat tracker missed) is compressed up to its first beat after 0 s.
"""

from __future__ import annotations

import io
from collections.abc import Sequence

import mido

from ..schema import ChordEvent, MelodyNote, PartNote, Score
from .theory import parse_chord, parse_note_name, quality_from_name
from .timemap import TimeMap, beat_ticks_for

_MAJOR_KEYS = {-7: "Cb", -6: "Gb", -5: "Db", -4: "Ab", -3: "Eb", -2: "Bb", -1: "F", 0: "C", 1: "G", 2: "D",
               3: "A", 4: "E", 5: "B", 6: "F#", 7: "C#"}
_MINOR_KEYS = {-7: "Abm", -6: "Ebm", -5: "Bbm", -4: "Fm", -3: "Cm", -2: "Gm", -1: "Dm", 0: "Am", 1: "Em",
               2: "Bm", 3: "F#m", 4: "C#m", 5: "G#m", 6: "D#m", 7: "A#m"}
# General MIDI programs (0-based) and channels per track. Channel 9 is drums.
PROGRAMS = {"melody": 53, "chords": 4, "piano": 0, "guitar": 25, "bass": 33, "other": 48}
CHANNELS = {"melody": 0, "chords": 1, "piano": 2, "guitar": 3, "bass": 4, "other": 5}
MELODY_VELOCITY = 96
CHORD_VELOCITY = 64
ALIGN_EPS_S = 0.0005  # bar 0 this close to 0 s needs no lead-in
MAX_TEMPO = 0xFFFFFF  # largest MIDI set_tempo value (µs per quarter)

# Event order at equal ticks: note-offs, then meta, then program changes, then note-ons.
_OFF, _META, _PROGRAM, _ON = 0, 1, 2, 3


def _track(events: list[tuple[int, int, int, mido.Message | mido.MetaMessage]], end_tick: int) -> mido.MidiTrack:
    track = mido.MidiTrack()
    last = 0
    for tick, _, _, msg in sorted(events, key=lambda e: (e[0], e[1], e[2])):
        track.append(msg.copy(time=tick - last))
        last = tick
    track.append(mido.MetaMessage("end_of_track", time=max(0, end_tick - last)))
    return track


def _notes(events: list, notes: Sequence[MelodyNote | PartNote], channel: int, velocity: int | None,
           lead: int) -> None:
    for i, n in enumerate(notes):
        vel = velocity if velocity is not None else int(getattr(n, "velocity", 80))
        vel = max(1, min(127, vel))
        events.append((lead + n.tick, _ON, i, mido.Message("note_on", channel=channel, note=n.midi, velocity=vel)))
        events.append((lead + n.tick + n.dur, _OFF, i,
                       mido.Message("note_off", channel=channel, note=n.midi, velocity=0)))


def chord_voicing(chord: ChordEvent) -> list[int]:
    """Close-position block chord around C3-B4 plus the bass note an octave below."""
    root = parse_note_name(chord.root) if chord.root else None
    if root is None:
        return []
    quality = quality_from_name(chord.quality)
    if quality is None:
        try:
            spec = parse_chord(chord.symbol)
        except ValueError:
            spec = None
        quality = spec.quality if spec else quality_from_name("maj")
    assert quality is not None
    base = 48 + root.pc
    tones = sorted({base + p for p in quality.pcs})
    bass_name = parse_note_name(chord.bass) if chord.bass else None
    bass = 36 + (bass_name.pc if bass_name else root.pc)
    return [bass, *tones]


def _clamp_tempo(us_per_quarter: float) -> int:
    return max(1, min(MAX_TEMPO, int(round(us_per_quarter))))


def lead_in_ticks(score: Score) -> int:
    """MIDI ticks put before bar 0 to stand for the silence before it (0 when none).

    Whole bars of the song's meter, as many as fit the silence at the song's own
    tempo (at least one; a long silence never needs a tempo slower than MIDI allows)."""
    bars = score.bars
    if not bars or bars[0].start_s <= ALIGN_EPS_S:
        return 0
    beat = beat_ticks_for(score.ppq, score.time_signature)
    bar_ticks = score.time_signature.numerator * beat
    full = next((b for b in bars if not b.pickup), bars[0])
    bar_s = (full.end_s - full.start_s) * bar_ticks / max(full.ticks, 1)
    n = max(1, round(bars[0].start_s / bar_s)) if bar_s > 0 else 1
    while bars[0].start_s * 1e6 * score.ppq / (n * bar_ticks) > MAX_TEMPO:
        n += 1
    return n * bar_ticks


def tempo_events(score: Score) -> list[tuple[int, int]]:
    """(MIDI tick, microseconds per quarter) at every beat, with error diffusion, such
    that MIDI time equals audio time at every beat at or after 0 s. MIDI ticks are
    score ticks shifted by :func:`lead_in_ticks`."""
    tm = TimeMap(score.bars, score.ppq, score.time_signature)
    anchors = tm.anchors
    ppq = score.ppq
    if len(anchors) < 2:
        return [(0, 500000)]
    lead = lead_in_ticks(score)
    out: list[tuple[int, int]] = []
    origin = 0.0  # audio time of MIDI time 0
    midi_us = 0.0
    first = 0  # anchors before this one were covered by the opening tempo
    start = anchors[0][1]
    if lead:
        tempo = _clamp_tempo(start * 1e6 * ppq / lead)
        out.append((0, tempo))
        midi_us = tempo * lead / ppq
    elif start < -ALIGN_EPS_S:
        # The grid starts before the audio: squeeze the ticks up to the first beat
        # after 0 s into the time the audio has for them.
        f = next((i for i, (_, s) in enumerate(anchors) if s > ALIGN_EPS_S), None)
        if f is None:
            origin = start  # nothing after 0 s to align to
        else:
            tf, sf = anchors[f]
            tempo = _clamp_tempo(sf * 1e6 * ppq / tf)
            out.append((0, tempo))
            midi_us = tempo * tf / ppq
            first = f
    last = out[-1][1] if out else None
    for (ta, _), (tb, sb) in zip(anchors[first:], anchors[first + 1:]):
        dticks = tb - ta
        tempo = _clamp_tempo(((sb - origin) * 1e6 - midi_us) * ppq / dticks)
        if tempo != last:
            out.append((int(ta) + lead, tempo))
            last = tempo
        midi_us += tempo * dticks / ppq
    return out


def to_midi(score: Score) -> bytes:
    ppq = score.ppq
    bars = score.bars
    lead = lead_in_ticks(score)  # MIDI tick = lead + score tick
    end_tick = lead + (bars[-1].tick + bars[-1].ticks if bars else 0)
    ts = score.time_signature
    mid = mido.MidiFile(type=1, ticks_per_beat=ppq, charset="utf-8")

    conductor: list = [(0, _META, 0, mido.MetaMessage("track_name", name=score.title or "Overtone"))]
    clocks = max(1, 96 // ts.denominator)

    def time_signature(tick: int, numerator: int) -> None:
        conductor.append((tick, _META, 1, mido.MetaMessage(
            "time_signature", numerator=numerator, denominator=ts.denominator, clocks_per_click=clocks,
            notated_32nd_notes_per_beat=8)))

    # A pickup bar gets its own short signature so DAW bar lines fall on the music's;
    # the lead-in (silence before bar 0) is whole bars of the song's meter.
    if lead:
        time_signature(0, ts.numerator)
    if bars and bars[0].pickup:
        time_signature(lead, max(1, len(bars[0].beats_s)))
        if len(bars) > 1:
            time_signature(lead + bars[1].tick, ts.numerator)
    elif not lead:
        time_signature(0, ts.numerator)
    fifths = max(-7, min(7, score.key.fifths))
    key_name = (_MINOR_KEYS if score.key.mode == "minor" else _MAJOR_KEYS)[fifths]
    conductor.append((0, _META, 2, mido.MetaMessage("key_signature", key=key_name)))
    for tick, tempo in tempo_events(score):
        conductor.append((tick, _META, 3, mido.MetaMessage("set_tempo", tempo=tempo)))
    for s in score.sections:
        if 0 <= s.start_bar < len(bars):
            conductor.append((lead + bars[s.start_bar].tick, _META, 4, mido.MetaMessage("marker", text=s.label)))
    mid.tracks.append(_track(conductor, end_tick))

    if score.melody:
        ev: list = [(0, _META, -1, mido.MetaMessage("track_name", name="Melody")),
                    (0, _PROGRAM, 0, mido.Message("program_change", channel=CHANNELS["melody"],
                                                  program=PROGRAMS["melody"]))]
        _notes(ev, score.melody, CHANNELS["melody"], MELODY_VELOCITY, lead)
        for i, n in enumerate(score.melody):
            if n.lyric and n.lyric.strip() and n.lyric.strip() != "_":
                ev.append((lead + n.tick, _META, i, mido.MetaMessage("lyrics", text=n.lyric.strip())))
        mid.tracks.append(_track(ev, end_tick))

    real_chords = [c for c in score.chords if c.root]
    if score.chords:
        ch = CHANNELS["chords"]
        ev = [(0, _META, -1, mido.MetaMessage("track_name", name="Chords")),
              (0, _PROGRAM, 0, mido.Message("program_change", channel=ch, program=PROGRAMS["chords"]))]
        for i, c in enumerate(score.chords):
            ev.append((lead + c.tick, _META, i, mido.MetaMessage("text", text=c.symbol)))
        for i, c in enumerate(real_chords):
            for k, pitch in enumerate(chord_voicing(c)):
                vel = CHORD_VELOCITY + (8 if k == 0 else 0)
                ev.append((lead + c.tick, _ON, i * 16 + k,
                           mido.Message("note_on", channel=ch, note=pitch, velocity=vel)))
                ev.append((lead + c.tick + c.dur, _OFF, i * 16 + k,
                           mido.Message("note_off", channel=ch, note=pitch, velocity=0)))
        mid.tracks.append(_track(ev, end_tick))

    spare = [c for c in range(16) if c != 9 and c not in CHANNELS.values()]
    for name, notes in score.parts.items():
        if not notes:
            continue
        if name in CHANNELS:
            ch = CHANNELS[name]
        elif name in ("drums", "percussion"):
            ch = 9  # General MIDI percussion channel
        else:
            ch = spare.pop(0) if spare else 15
        ev = [(0, _META, -1, mido.MetaMessage("track_name", name=name.capitalize())),
              (0, _PROGRAM, 0, mido.Message("program_change", channel=ch, program=PROGRAMS.get(name, 0)))]
        _notes(ev, notes, ch, None, lead)
        mid.tracks.append(_track(ev, end_tick))

    buf = io.BytesIO()
    mid.save(file=buf)
    return buf.getvalue()
