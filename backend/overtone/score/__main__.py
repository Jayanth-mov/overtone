"""Build the smart lead sheet for one song folder and optionally write the exports.

    uv run --project backend python -m overtone.score data/songs/<id>
    uv run --project backend python -m overtone.score data/songs/<id> --out .cache/score-out

The song record is read from ``<song_dir>/song.json`` when it exists (so its
overrides apply); otherwise a minimal record is used. Without ``--out`` only a
summary is printed; with it, score.json, score.mid, score.musicxml and
score.chordpro are written there. This is a debugging aid: the pipeline's job
runner calls :func:`overtone.score.build_score` itself.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from ..schema import Song
from . import build_score, to_chordpro, to_midi, to_musicxml


def _song(song_dir: Path, title: str | None, duration: float | None) -> Song:
    record = song_dir / "song.json"
    if record.is_file():
        song = Song.model_validate_json(record.read_text(encoding="utf-8"))
    else:
        song = Song(id=song_dir.name, title=song_dir.name, filename="audio.wav", created_at="1970-01-01T00:00:00Z")
    update: dict = {}
    if title:
        update["title"] = title
    if duration is not None:
        update["duration_s"] = duration
    return song.model_copy(update=update) if update else song


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m overtone.score", description=__doc__.split("\n\n")[0])
    ap.add_argument("song_dir", type=Path, help="song folder containing analysis/*.json")
    ap.add_argument("--out", type=Path, help="write score.json and the exports into this folder")
    ap.add_argument("--title", help="override the title")
    ap.add_argument("--duration", type=float, help="override the duration in seconds")
    args = ap.parse_args(argv)
    if not args.song_dir.is_dir():
        print(f"not a folder: {args.song_dir}", file=sys.stderr)
        return 2
    score = build_score(args.song_dir, _song(args.song_dir, args.title, args.duration))
    ts = score.time_signature
    pickup = score.bars[0].ticks // (480 * 4 // ts.denominator) if score.bars[0].pickup else 0
    print(f"{score.title}: {len(score.bars)} bars of {ts.numerator}/{ts.denominator}"
          f"{f' (pickup of {pickup} beats)' if pickup else ''}, {score.tempo_bpm:g} BPM, "
          f"key {score.key.tonic} {score.key.mode} ({score.key.confidence:.0%})")
    print(f"  {len(score.sections)} sections ({', '.join(s.label for s in score.sections)})")
    print(f"  {len(score.chords)} chords, {len(score.melody)} melody notes, {len(score.lyrics)} lyric lines, "
          f"parts: {', '.join(f'{k} {len(v)}' for k, v in score.parts.items()) or 'none'}")
    for w in score.warnings:
        print(f"  warning: {w}")
    if args.out:
        args.out.mkdir(parents=True, exist_ok=True)
        (args.out / "score.json").write_text(score.model_dump_json(indent=1), encoding="utf-8")
        (args.out / "score.mid").write_bytes(to_midi(score))
        (args.out / "score.musicxml").write_text(to_musicxml(score), encoding="utf-8")
        (args.out / "score.chordpro").write_text(to_chordpro(score), encoding="utf-8")
        print(f"  wrote score.json, score.mid, score.musicxml, score.chordpro to {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
