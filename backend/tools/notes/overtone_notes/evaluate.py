"""Evaluate the notes tool against the synthetic fixtures' ground truth (mir_eval).

    uv run --project backend/tools/notes python -m overtone_notes.evaluate \
        [--fixtures fixtures] [--slugs synth_pop,synth_waltz] [--parts piano,bass,guitar,other] \
        [--stems-dir DIR] [--device auto] [--json report.json]

For every fixture and part that has both a stem and a truth part, the stem is transcribed
with exactly the CLI's code path and scored with ``mir_eval.transcription``:

* onset-only P/R/F1 (onset within 50 ms, pitch within 50 cents), and
* P/R/F1 with offsets (additionally the offset within 20 % of the note's length, or 50 ms).

``--stems-dir DIR`` scores stems from somewhere else (e.g. a separation run on the fixture
mix): ``DIR/<slug>/<part>.wav|.flac`` or ``DIR/<part>.wav|.flac`` with a single slug.
Wrap the call in ``scripts/mlrun``: it runs the models.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import mir_eval
import numpy as np

from . import __version__
from .audio import load_audio
from .parts import PART_NAMES
from .transcribe import notes_document, transcribe_audio


def _hz(midi: list[int] | np.ndarray) -> np.ndarray:
    return 440.0 * 2.0 ** ((np.asarray(midi, dtype=float) - 69.0) / 12.0)


def score(ref: list[dict], est: list[tuple[float, float, int]]) -> dict[str, float]:
    """mir_eval transcription metrics plus the median onset error of matched notes."""
    out = {"ref_notes": len(ref), "est_notes": len(est)}
    if not ref or not est:
        out.update({k: 0.0 for k in ("onset_p", "onset_r", "onset_f", "offset_p", "offset_r", "offset_f",
                                     "onset_f_150ms")})
        out["onset_bias_ms"] = 0.0
        return out
    ri = np.array([[n["start"], n["end"]] for n in ref], dtype=float)
    rp = _hz([n["midi"] for n in ref])
    ei = np.array([[s, e] for s, e, _ in est], dtype=float)
    ep = _hz([m for _, _, m in est])
    p, r, f, _ = mir_eval.transcription.precision_recall_f1_overlap(ri, rp, ei, ep, offset_ratio=None)
    po, ro, fo, _ = mir_eval.transcription.precision_recall_f1_overlap(ri, rp, ei, ep)
    # Slow attacks (pads, strings) have no sharp onset: a looser tolerance shows whether the
    # notes themselves were found.
    _, _, f150, _ = mir_eval.transcription.precision_recall_f1_overlap(ri, rp, ei, ep, onset_tolerance=0.15,
                                                                       offset_ratio=None)
    matched = mir_eval.transcription.match_notes(ri, rp, ei, ep, offset_ratio=None)
    bias = float(np.median([ei[j, 0] - ri[i, 0] for i, j in matched])) * 1000 if matched else 0.0
    out.update({"onset_p": p, "onset_r": r, "onset_f": f, "offset_p": po, "offset_r": ro, "offset_f": fo,
                "onset_f_150ms": f150, "onset_bias_ms": bias})
    return out


def _stem_path(slug: str, part: str, fixtures: Path, stems_dir: Path | None, single: bool) -> Path | None:
    candidates = []
    if stems_dir is None:
        candidates.append(fixtures / slug / "stems" / f"{part}.flac")
    else:
        for ext in ("wav", "flac"):
            candidates.append(stems_dir / slug / f"{part}.{ext}")
            if single:
                candidates.append(stems_dir / f"{part}.{ext}")
    return next((c for c in candidates if c.is_file()), None)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m overtone_notes.evaluate", description=__doc__.split("\n\n")[0])
    ap.add_argument("--fixtures", type=Path, default=None, help="fixtures folder (default: <project>/fixtures)")
    ap.add_argument("--slugs", default="synth_pop,synth_waltz")
    ap.add_argument("--parts", default=",".join(PART_NAMES))
    ap.add_argument("--stems-dir", type=Path, default=None)
    ap.add_argument("--device", default="auto", choices=["auto", "mps", "cpu"])
    ap.add_argument("--engine", default="auto")
    ap.add_argument("--json", type=Path, default=None, help="also write the results as JSON")
    ap.add_argument("--save-notes", type=Path, default=None,
                    help="also write each transcription as <DIR>/<fixture>.notes.<part>.json")
    args = ap.parse_args(argv)

    fixtures = args.fixtures or Path(__file__).resolve().parents[4] / "fixtures"
    slugs = [s for s in args.slugs.split(",") if s]
    parts = [p for p in args.parts.split(",") if p]
    rows = []
    for slug in slugs:
        truth = json.loads((fixtures / slug / "truth.json").read_text())
        for part in parts:
            ref = truth.get("parts", {}).get(part)
            stem = _stem_path(slug, part, fixtures, args.stems_dir, len(slugs) == 1)
            if ref is None or stem is None:
                continue
            audio = load_audio(stem)
            t0 = time.perf_counter()
            outcome = transcribe_audio(audio, part, engine=args.engine, device=args.device,
                                       log=lambda m, level="info": print(f"    [{level}] {m}", file=sys.stderr))
            secs = time.perf_counter() - t0
            est = [(n.start, n.end, n.midi) for n in outcome.notes]
            if args.save_notes:
                args.save_notes.mkdir(parents=True, exist_ok=True)
                doc = notes_document(outcome, __version__, secs)
                (args.save_notes / f"{slug}.notes.{part}.json").write_text(json.dumps(doc))
            row = {"fixture": slug, "part": part, "stem": str(stem), "model": outcome.model, "device": outcome.device,
                   "audio_s": round(audio.duration_s, 3), "seconds": round(secs, 3), **score(ref, est)}
            rows.append(row)
            print(f"{slug:12s} {part:7s} {outcome.model:19s} {outcome.device:4s} "
                  f"notes {row['est_notes']:4d}/{row['ref_notes']:<4d} "
                  f"onset P {row['onset_p']:.3f} R {row['onset_r']:.3f} F1 {row['onset_f']:.3f} | "
                  f"+offset F1 {row['offset_f']:.3f} | F1@150ms {row['onset_f_150ms']:.3f} | "
                  f"bias {row['onset_bias_ms']:+5.1f} ms | "
                  f"{secs:5.2f} s for {audio.duration_s:.1f} s", flush=True)
    if args.json:
        args.json.write_text(json.dumps(rows, indent=2))
    return 0 if rows else 1


if __name__ == "__main__":
    sys.exit(main())
