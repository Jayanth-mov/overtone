"""Evaluation helpers (development only; needs the ``dev`` dependency group for mir_eval).

    python -m overtone_vocals.evaluate melody  [--fixtures DIR] [--baseline]
        Note transcription on the synthetic fixtures' ground-truth vocal stems with mir_eval
        (onset tolerance 50 ms, pitch tolerance 50 cents): F1 without and with offsets.
        --baseline also scores swift-f0's own segment_notes() for comparison.
    python -m overtone_vocals.evaluate words   --melody melody.json --timings song.timings.json [--offset S]
        Real songs have no note truth; every word starts on a note, so the share of annotated
        word onsets that have a detected note onset nearby is a recall proxy.
    python -m overtone_vocals.evaluate wer     --lyrics lyrics.json --reference song.lyrics.txt
                                               [--timings song.timings.json] [--start S --end S]
        Word error rate after normalisation (case, punctuation, curly quotes, leading
        apostrophes); with --timings also the start-time error of matched words.
    python -m overtone_vocals.evaluate songs   --songs-dir DIR --out DIR [--songs a,b] [--sources vocals,mix,blend]
        Runs the lyrics pipeline on <songs-dir>/<slug>/{stems/vocals.wav,audio.wav} for each
        audio source in one process (one model load, one ML-lock acquisition: wrap it in
        scripts/mlrun) and scores each against data/test-songs/<slug>.lyrics.txt (+ timings).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
import unicodedata
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[4]


# --------------------------------------------------------------------------- melody


def note_scores(ref: list[dict], est: list[dict]) -> dict[str, float]:
    import mir_eval

    from .segment import midi_to_hz

    ref_i = np.array([[n["start"], n["end"]] for n in ref], dtype=float).reshape(-1, 2)
    ref_p = midi_to_hz(np.array([n["midi"] for n in ref], dtype=float))
    est_i = np.array([[n["start"], n["end"]] for n in est], dtype=float).reshape(-1, 2)
    est_p = midi_to_hz(np.array([n.get("pitch", n["midi"]) for n in est], dtype=float))
    if len(est) == 0:
        return {"P": 0.0, "R": 0.0, "F": 0.0, "P_off": 0.0, "R_off": 0.0, "F_off": 0.0, "F_onset_only": 0.0}
    p, r, f, _ = mir_eval.transcription.precision_recall_f1_overlap(
        ref_i, ref_p, est_i, est_p, onset_tolerance=0.05, pitch_tolerance=50.0, offset_ratio=None)
    po, ro, fo, _ = mir_eval.transcription.precision_recall_f1_overlap(
        ref_i, ref_p, est_i, est_p, onset_tolerance=0.05, pitch_tolerance=50.0, offset_ratio=0.2,
        offset_min_tolerance=0.05)
    _, _, f_on = mir_eval.transcription.onset_precision_recall_f1(ref_i, est_i, onset_tolerance=0.05)
    return {"P": p, "R": r, "F": f, "P_off": po, "R_off": ro, "F_off": fo, "F_onset_only": f_on}


def eval_fixture(folder: Path, baseline: bool = False) -> dict:
    from . import f0
    from .audio import load_mono
    from .melody import build_document

    truth = json.loads((folder / "truth.json").read_text())
    audio = load_mono(folder / "stems" / "vocals.flac", f0.SAMPLE_RATE)
    t = time.monotonic()
    track = f0.track(audio.samples)
    t_f0 = time.monotonic() - t
    t = time.monotonic()
    doc = build_document(track, audio.duration_s)
    t_seg = time.monotonic() - t
    out = {"fixture": folder.name, "ref_notes": len(truth["melody"]), "est_notes": len(doc["notes"]),
           "ours": note_scores(truth["melody"], doc["notes"]), "f0_s": round(t_f0, 3), "segment_s": round(t_seg, 3),
           "audio_s": round(audio.duration_s, 2)}
    if baseline:
        from swift_f0 import PitchResult, segment_notes

        res = PitchResult(np.arange(len(track.hz)) * track.hop_s + track.t0_s, track.hz, track.confidence,
                          track.loudness_db)
        base = [{"start": n.start, "end": n.end, "midi": int(round(69 + 12 * np.log2(n.pitch_hz / 440))),
                 "pitch": 69 + 12 * np.log2(n.pitch_hz / 440)} for n in segment_notes(res)]
        out["swift_f0_segment_notes"] = note_scores(truth["melody"], base)
        out["baseline_notes"] = len(base)
    return out


def word_onset_recall(melody: dict, words: list[dict], offset: float = 0.0,
                      tolerances: tuple[float, ...] = (0.05, 0.1, 0.2)) -> dict:
    onsets = np.array(sorted(n["start"] for n in melody["notes"]))
    starts = np.array([w["start"] + offset for w in words])
    if onsets.size == 0 or starts.size == 0:
        return {f"within_{int(t * 1000)}ms": 0.0 for t in tolerances} | {"words": int(starts.size)}
    idx = np.clip(np.searchsorted(onsets, starts), 1, len(onsets) - 1)
    nearest = np.minimum(np.abs(onsets[idx] - starts), np.abs(onsets[idx - 1] - starts))
    signed_idx = np.where(np.abs(onsets[idx] - starts) < np.abs(onsets[idx - 1] - starts), idx, idx - 1)
    signed = onsets[signed_idx] - starts
    out = {f"within_{int(t * 1000)}ms": round(float(np.mean(nearest <= t)), 3) for t in tolerances}
    close = np.abs(signed) <= 0.2
    out["median_offset_ms"] = round(float(np.median(signed[close]) * 1000), 1) if close.any() else None
    out["words"] = int(starts.size)
    out["notes"] = int(onsets.size)
    return out


# --------------------------------------------------------------------------- lyrics


def normalize_words(text: str) -> list[str]:
    t = unicodedata.normalize("NFKC", text).lower()
    t = t.replace("’", "'").replace("‘", "'").replace("`", "'")
    t = re.sub(r"[^\w\s']", " ", t)
    tokens = []
    for tok in t.split():
        tok = tok.strip("'_")
        if tok:
            tokens.append(tok)
    return tokens


def edit_alignment(ref: list[str], hyp: list[str]) -> tuple[int, int, int, list[tuple[int, int]]]:
    """Levenshtein alignment: (substitutions, deletions, insertions, matched index pairs)."""
    n, m = len(ref), len(hyp)
    d = np.zeros((n + 1, m + 1), dtype=np.int32)
    d[:, 0] = np.arange(n + 1)
    d[0, :] = np.arange(m + 1)
    for i in range(1, n + 1):
        ri = ref[i - 1]
        for j in range(1, m + 1):
            cost = 0 if ri == hyp[j - 1] else 1
            d[i, j] = min(d[i - 1, j] + 1, d[i, j - 1] + 1, d[i - 1, j - 1] + cost)
    i, j = n, m
    s = de = ins = 0
    pairs: list[tuple[int, int]] = []
    while i > 0 or j > 0:
        if i > 0 and j > 0 and d[i, j] == d[i - 1, j - 1] + (0 if ref[i - 1] == hyp[j - 1] else 1):
            if ref[i - 1] == hyp[j - 1]:
                pairs.append((i - 1, j - 1))
            else:
                s += 1
            i, j = i - 1, j - 1
        elif i > 0 and d[i, j] == d[i - 1, j] + 1:
            de += 1
            i -= 1
        else:
            ins += 1
            j -= 1
    pairs.reverse()
    return s, de, ins, pairs


def wer(reference: str, hypothesis: str) -> dict:
    ref = normalize_words(reference)
    hyp = normalize_words(hypothesis)
    s, de, ins, pairs = edit_alignment(ref, hyp)
    n = max(1, len(ref))
    return {"wer": round((s + de + ins) / n, 4), "sub": s, "del": de, "ins": ins, "ref_words": len(ref),
            "hyp_words": len(hyp), "matched": len(pairs)}


def lyrics_words(lyrics: dict, start: float | None = None, end: float | None = None) -> list[dict]:
    out = []
    for seg in lyrics["segments"]:
        for w in seg["words"]:
            if start is not None and w["start"] < start:
                continue
            if end is not None and w["start"] >= end:
                continue
            for tok in normalize_words(w["text"]):
                out.append({"text": tok, "start": w["start"], "end": w["end"]})
    return out


def timing_errors(ref_words: list[dict], hyp_words: list[dict]) -> dict:
    ref = [w["text"] for w in ref_words]
    hyp = [w["text"] for w in hyp_words]
    _, _, _, pairs = edit_alignment(ref, hyp)
    if not pairs:
        return {"matched": 0}
    err = np.array([hyp_words[j]["start"] - ref_words[i]["start"] for i, j in pairs])
    return {"matched": len(pairs), "of_ref": len(ref), "median_start_error_ms": round(float(np.median(err)) * 1000, 1),
            "mae_ms": round(float(np.mean(np.abs(err))) * 1000, 1),
            "within_100ms": round(float(np.mean(np.abs(err) <= 0.1)), 3),
            "within_300ms": round(float(np.mean(np.abs(err) <= 0.3)), 3)}


def eval_songs(songs_dir: Path, out_root: Path, songs: list[str], sources: list[str],
               reference_dir: Path = ROOT / "data" / "test-songs") -> list[dict]:
    from . import models
    from .lyrics import LyricsOptions, run
    from .protocol import Protocol

    rows = []
    for slug in songs:
        vocals = songs_dir / slug / "stems" / "vocals.wav"
        mix = songs_dir / slug / "audio.wav"
        ref_text = (reference_dir / f"{slug}.lyrics.txt").read_text(encoding="utf-8")
        timings = reference_dir / f"{slug}.timings.json"
        for source in sources:
            out = out_root / f"{slug}-{source}"
            out.mkdir(parents=True, exist_ok=True)
            started = time.monotonic()
            with open(out / "events.jsonl", "w", encoding="utf-8") as fh:
                run(vocals, mix, out, Protocol(fh), LyricsOptions(source=source), models.models_root(None))
            elapsed = time.monotonic() - started
            doc = json.loads((out / "lyrics.json").read_text())
            hyp = lyrics_words(doc)
            row = {"song": slug, "source": source, "seconds": round(elapsed, 1),
                   **wer(ref_text, " ".join(w["text"] for w in hyp))}
            if timings.is_file():
                ref_words = [{"text": t, "start": w["start"]} for w in json.loads(timings.read_text())["words"]
                             for t in normalize_words(w["text"])]
                row["timing"] = timing_errors(ref_words, hyp)
            rows.append(row)
            print(json.dumps(row), flush=True)
    return rows


# --------------------------------------------------------------------------- CLI


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m overtone_vocals.evaluate")
    sub = p.add_subparsers(dest="cmd", required=True)
    m = sub.add_parser("melody")
    m.add_argument("--fixtures", type=Path, default=ROOT / "fixtures")
    m.add_argument("--only", default="synth_pop,synth_waltz")
    m.add_argument("--baseline", action="store_true")
    w = sub.add_parser("words")
    w.add_argument("--melody", type=Path, required=True)
    w.add_argument("--timings", type=Path, required=True)
    w.add_argument("--offset", type=float, default=0.0, help="add to the reference times (excerpts)")
    e = sub.add_parser("wer")
    e.add_argument("--lyrics", type=Path, required=True)
    e.add_argument("--reference", type=Path, required=True, help="text file, or a timings JSON with 'lines'")
    e.add_argument("--timings", type=Path, default=None, help="JSON with 'words' [{start,end,text}]")
    e.add_argument("--start", type=float, default=None)
    e.add_argument("--end", type=float, default=None)
    s = sub.add_parser("songs")
    s.add_argument("--songs-dir", type=Path, required=True)
    s.add_argument("--out", type=Path, required=True)
    s.add_argument("--songs", default="is_it_right,feel_stripped,let_it_in")
    s.add_argument("--sources", default="vocals,mix,blend")
    args = p.parse_args(argv)

    if args.cmd == "songs":
        eval_songs(args.songs_dir, args.out, [x for x in args.songs.split(",") if x],
                   [x for x in args.sources.split(",") if x])
        return 0

    if args.cmd == "melody":
        results = [eval_fixture(args.fixtures / name, args.baseline) for name in args.only.split(",") if name]
        print(json.dumps(results, indent=1))
        return 0
    if args.cmd == "words":
        melody = json.loads(args.melody.read_text())
        words = json.loads(args.timings.read_text())["words"]
        print(json.dumps(word_onset_recall(melody, words, args.offset), indent=1))
        return 0
    lyrics = json.loads(args.lyrics.read_text())
    if args.reference.suffix == ".json":
        reference = " ".join(line["text"] for line in json.loads(args.reference.read_text())["lines"])
    else:
        reference = args.reference.read_text(encoding="utf-8")
    hyp_words = lyrics_words(lyrics, args.start, args.end)
    out = {"lyrics": str(args.lyrics), **wer(reference, " ".join(w["text"] for w in hyp_words))}
    if args.timings:
        ref_words = [{"text": t, "start": w["start"]} for w in json.loads(args.timings.read_text())["words"]
                     for t in normalize_words(w["text"])]
        out["timing"] = timing_errors(ref_words, hyp_words)
    out["elapsed_s"] = lyrics.get("tool", {}).get("elapsed_s")
    print(json.dumps(out, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
