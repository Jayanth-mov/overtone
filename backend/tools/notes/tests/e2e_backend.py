"""End-to-end check of the notes tool inside the real pipeline (backend job runner).

Run it in the BACKEND's environment, from the project root:

    . scripts/env.sh && uv run --project backend python backend/tools/notes/tests/e2e_backend.py [--fixture synth_pop]

It creates a throwaway library under ``.cache/notes/e2e``, imports the fixture's mix (the real
``ingest`` stage), puts the fixture's ground-truth stems and beats in place as if ``separate``
and ``rhythm`` had run, then runs the ``notes`` stage exactly as the app does: the job runner
starts ``python -m overtone_notes transcribe`` through ``uv run`` and ``scripts/mlrun`` for
every piano/guitar/bass stem, validates each ``notes.<part>.json`` against ``schema.NotesFile``,
commits it, and rebuilds ``score.json``.  Exits 0 when the stage is done and the score holds
every part.  (Not collected by pytest: its name does not start with ``test_``.)
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf

from overtone import media
from overtone.config import Settings
from overtone.schema import BeatsFile, NotesFile, Score, SongOptions
from overtone.services import Services
from overtone.util import rmtree

ROOT = Path(__file__).resolve().parents[4]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--fixture", default="synth_pop")
    ap.add_argument("--timeout", type=float, default=3600.0, help="seconds to wait (includes waiting for the ML lock)")
    args = ap.parse_args()

    fixture = ROOT / "fixtures" / args.fixture
    truth = json.loads((fixture / "truth.json").read_text())
    base = ROOT / ".cache" / "notes" / "e2e"
    rmtree(base)
    settings = Settings.from_env().with_(data_dir=base / "data", cache_dir=base / "cache", lock_data_dir=False,
                                         resume_on_start=False)
    svc = Services.build(settings)
    svc.start()
    try:
        upload = svc.library.new_incoming_path(".flac")
        shutil.copyfile(fixture / "mix.flac", upload)
        song = svc.library.create(upload=upload, filename="mix.flac", title=truth["title"], artist=None,
                                  duration_s=truth["duration_s"], channels=2, size_bytes=upload.stat().st_size,
                                  options=SongOptions())
        svc.jobs.submit(song.id, ["ingest"])
        assert svc.jobs.wait_idle(600), "ingest did not finish"
        paths = svc.library.paths(song.id)
        frames = media.wav_info(paths.audio).frames

        # Ground-truth stems and beats stand in for the separate and rhythm stages.
        parts = [s for s in truth["stems"] if s in ("piano", "guitar", "bass")]
        for stem in parts:
            data, sr = sf.read(fixture / "stems" / f"{stem}.flac", dtype="int16", always_2d=True)
            assert sr == 44100 and data.shape[0] == frames, (stem, sr, data.shape, frames)
            sf.write(paths.stem(stem), data, sr, subtype="PCM_16")
        beats = BeatsFile.model_validate({"tool": {"name": "fixture", "version": "1", "model": "ground truth",
                                                   "device": "cpu", "elapsed_s": 0.0},
                                          "beats": truth["beats"], "downbeats": truth["downbeats"]})
        paths.analysis("beats").write_text(beats.model_dump_json())

        started = time.monotonic()
        svc.jobs.submit(song.id, ["notes"])
        assert svc.jobs.wait_idle(args.timeout), "notes stage did not finish"
        song = svc.library.get(song.id)
        st = song.stages["notes"]
        print(f"notes stage: {st.status}; {st.message}; model {st.model}; {time.monotonic() - started:.0f} s "
              f"(including waits for the ML lock)")
        if st.status != "done":
            print(paths.log("notes").read_text()[-3000:], file=sys.stderr)
            return 1
        score = Score.model_validate_json(paths.score.read_text())
        ok = True
        for part in parts:
            nf = NotesFile.model_validate_json(paths.analysis(f"notes.{part}").read_text())
            ref = truth["parts"][part]
            quantized = score.parts.get(part, [])
            print(f"  {part:6s} {nf.tool.model:19s} {nf.tool.device:4s} {nf.tool.elapsed_s:6.1f} s: "
                  f"{len(nf.notes)} notes (truth {len(ref)}), {len(nf.pedal)} pedal spans; "
                  f"score.parts[{part!r}] has {len(quantized)} quantized notes")
            if part == "bass":
                starts = np.array([n.start for n in nf.notes])
                ends = np.array([n.end for n in nf.notes])
                ok &= bool(np.all(ends[:-1] <= starts[1:] + 1e-6))
            ok &= len(quantized) > 0.8 * len(ref)
        print(f"score: {len(score.bars)} bars, warnings: {score.warnings}")
        print("E2E OK" if ok else "E2E FAILED")
        return 0 if ok else 1
    finally:
        svc.stop()


if __name__ == "__main__":
    sys.exit(main())
