"""Development benchmark: chord and key accuracy on the synthetic fixtures (mir_eval).

    scripts/mlrun uv run --project backend/tools/harmony python -m overtone_harmony.evaluate \
        [--fixtures fixtures] [--models ismir2019,btc] [--stems-dir-for synth_pop=DIR ...]
        [--beats-for synth_pop=beats.json ...] [--json out.json]

For every fixture and model it runs the network once per input (mix, harmonic stems) and then
decodes several ways (frame-level, beat-synchronous with the true beats), printing the
mir_eval chord scores (root, majmin, sevenths, …) against truth.json. ``--stems-dir-for``
points a fixture at *estimated* stems (e.g. from the separation tool) instead of its perfect
ground-truth stems. Needs the dev dependency group (mir_eval).
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np

from . import audio, chords as chords_mod, decode, keyfind, models, weights
from .decode import FrameScores

METRICS = ("root", "majmin", "majmin_inv", "sevenths", "sevenths_inv", "thirds", "triads", "tetrads", "mirex")


def project_root() -> Path:
    return Path(__file__).resolve().parents[4]


def load_truth(folder: Path) -> dict:
    return json.loads((folder / "truth.json").read_text())


def chord_metrics(truth: dict, segments: list[dict]) -> dict[str, float]:
    import mir_eval

    ref_int = np.array([[c["start"], c["end"]] for c in truth["chords"]])
    ref_lab = [c["label"] for c in truth["chords"]]
    est_int = np.array([[c["start"], c["end"]] for c in segments])
    est_lab = [c["label"] for c in segments]
    scores = mir_eval.chord.evaluate(ref_int, ref_lab, est_int, est_lab)
    out = {m: float(scores[m]) for m in METRICS}
    out["seg"] = float(scores["seg"])
    out["n_est"] = len(segments)
    out["n_ref"] = len(truth["chords"])
    return out


def run_decode(model: str, scores: FrameScores, duration: float, beats: chords_mod.BeatsInput | None,
               params: chords_mod.DecodeParams | None = None) -> list[dict]:
    p = params or chords_mod.DECODE[model]
    if beats is not None:
        units = decode.beat_units(beats.beats, beats.downbeats, duration, p.beat_penalty, p.downbeat_penalty)
    else:
        units = decode.frame_units(scores.times, scores.hop_s, duration, p.frame_penalty)
    return chords_mod.finalize(decode.decode(scores, units), duration)


def score_inputs(folder: Path, truth: dict, stems_override: Path | None) -> dict[str, np.ndarray]:
    mix_path = folder / "mix.flac"
    ys = {"mix": audio.load_mono(mix_path, models.SAMPLE_RATE)}
    stems_dir = stems_override or (folder / "stems")
    if stems_override is None:
        # Fixture stems are FLAC with names from truth.json; build a temporary harmonic sum.
        names = [n for n in audio.HARMONIC_STEMS if n in truth.get("stems", [])]
        total = None
        for n in names:
            y = audio.load_mono(stems_dir / f"{n}.flac", models.SAMPLE_RATE)
            total = y if total is None else total + y
        if total is not None:
            ys["stems"] = total
    else:
        src = audio.load_harmonic_stems(stems_dir, models.SAMPLE_RATE, audio.audio_info(mix_path), print)
        if src is not None:
            ys["stems"] = src.y
    return ys


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m overtone_harmony.evaluate")
    parser.add_argument("--fixtures", default=str(project_root() / "fixtures"))
    parser.add_argument("--names", default="synth_pop,synth_waltz")
    parser.add_argument("--models", default="ismir2019,btc")
    parser.add_argument("--device", default="auto")
    parser.add_argument("--models-dir", default=str(weights.default_models_dir()))
    parser.add_argument("--stems-dir-for", action="append", default=[], metavar="FIXTURE=DIR",
                        help="use estimated stems from DIR (<stem>.wav) for that fixture")
    parser.add_argument("--beats-for", action="append", default=[], metavar="FIXTURE=FILE",
                        help="use estimated beats (beats.json) instead of the true grid for that fixture")
    parser.add_argument("--penalties", default="", help="extra decode settings to try: model:frame:beat:downbeat,...")
    parser.add_argument("--json", help="write all results to this file")
    args = parser.parse_args(argv)

    from .__main__ import resolve_device

    device = resolve_device(args.device)
    overrides = dict(item.split("=", 1) for item in args.stems_dir_for)
    beat_files = dict(item.split("=", 1) for item in args.beats_for)
    extra: dict[str, list[chords_mod.DecodeParams]] = {}
    for item in filter(None, args.penalties.split(",")):
        m, f, b, d = item.split(":")
        extra.setdefault(m, []).append(chords_mod.DecodeParams(float(f), float(b), float(d)))

    results = []
    for name in args.names.split(","):
        folder = Path(args.fixtures) / name
        truth = load_truth(folder)
        duration = float(truth["duration_s"])
        if name in beat_files:  # estimated beats (e.g. from the rhythm tool) instead of the true grid
            beats = chords_mod.read_beats(Path(beat_files[name]))
        else:
            beats = chords_mod.BeatsInput(truth["beats"], truth["downbeats"])
        beats_kind = "estimated" if name in beat_files else "true"
        ys = score_inputs(folder, truth, Path(overrides[name]) if name in overrides else None)
        stems_kind = "estimated" if name in overrides else "true"
        for model in args.models.split(","):
            cache: dict[str, FrameScores] = {}
            for src, y in ys.items():
                t0 = time.monotonic()
                cache[src] = chords_mod.compute_scores(model, y, Path(args.models_dir), device)
                print(f"[{name}] {model} on {src}: inference {time.monotonic() - t0:.1f} s")
            if "stems" in cache:
                cache["both"] = chords_mod.average_scores(cache["mix"], cache["stems"])
            for src, scores in cache.items():
                for params in [chords_mod.DECODE[model], *extra.get(model, [])]:
                    for use_beats in (False, True):
                        segs = run_decode(model, scores, duration, beats if use_beats else None, params)
                        m = chord_metrics(truth, segs)
                        row = {"fixture": name, "model": model, "source": src, "stems": stems_kind,
                               "beats": use_beats, "beats_kind": beats_kind, "params": params.__dict__, **m}
                        results.append(row)
                        print(f"  {name:12s} {model:9s} {src:5s} beats={(beats_kind if use_beats else "none"):9s} "
                              f"pen={params.frame_penalty:g}/{params.beat_penalty:g}/{params.downbeat_penalty:g}  "
                              + "  ".join(f"{k}={m[k]:.3f}" for k in ("root", "majmin", "sevenths", "mirex", "seg"))
                              + f"  n={m['n_est']}/{m['n_ref']}")
        # Key, from audio alone and with the true chords.
        y_mix = ys["mix"]
        for with_chords in (False, True):
            est = keyfind.estimate(y_mix, truth["chords"] if with_chords else None)
            kf = keyfind.to_key_file(est)
            ok = (kf["tonic"], kf["mode"]) == (truth["key"]["tonic"], truth["key"]["mode"])
            print(f"  {name:12s} key{' +chords' if with_chords else '        '}: {kf['tonic']} {kf['mode']} "
                  f"p={kf['confidence']:.3f} ({'OK' if ok else 'WRONG'}; truth {truth['key']['tonic']} "
                  f"{truth['key']['mode']}); alternatives "
                  + ", ".join(f"{a['tonic']} {a['mode']} {a['score']:.3f}" for a in kf["alternatives"]))
            results.append({"fixture": name, "key_with_chords": with_chords, **kf, "correct": ok})
    if args.json:
        Path(args.json).write_text(json.dumps(results, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
