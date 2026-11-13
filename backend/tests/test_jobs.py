"""Job runner with fake tools: full pipeline, skip-if-done, failures, cancel, timeouts, restarts."""

from __future__ import annotations

import json
import os
import shutil
from collections.abc import Callable
from pathlib import Path

import pytest

from overtone import media
from overtone.config import Settings
from overtone.jobs import INTERRUPTED, KEPT_PREVIOUS, RESUME_MESSAGE
from overtone.schema import (
    CANONICAL_STEMS,
    STAGE_ORDER,
    NotesFile,
    Score,
    SeparationFile,
    Song,
    SongEvent,
    SongOptions,
    StageEvent,
)
from overtone.services import Services

from .conftest import copy_tools, make_wav, wait_for

MakeServices = Callable[[Settings], Services]


def add_song(svc: Services, tmp_path: Path, seconds: float = 3.0, name: str = "Test Song.wav",
             **opts: object) -> Song:
    src = make_wav(tmp_path / f"src-{len(svc.library.ids())}.wav", seconds=seconds)
    upload = svc.library.new_incoming_path(".wav")
    shutil.copyfile(src, upload)
    return svc.library.create(upload=upload, filename=name, title=Path(name).stem, artist=None, duration_s=seconds,
                              channels=2, size_bytes=upload.stat().st_size,
                              options=SongOptions(**opts))  # type: ignore[arg-type]


def record_events(svc: Services) -> list[object]:
    events: list[object] = []
    original = svc.hub.publish

    def publish(event: object) -> None:
        events.append(event)
        original(event)  # type: ignore[arg-type]

    svc.hub.publish = publish  # type: ignore[method-assign]
    return events


def run_pipeline(svc: Services, song_id: str, **kw: object) -> Song:
    svc.jobs.submit(song_id, **kw)  # type: ignore[arg-type]
    assert svc.jobs.wait_idle(60), "pipeline did not finish"
    return svc.library.get(song_id)


def tool_runs(log: Path) -> list[str]:
    return log.read_text().splitlines() if log.exists() else []


@pytest.fixture
def fake_log(tmp_path: Path) -> Path:
    return tmp_path / "tool-runs.log"


def env(settings: Settings, **values: str) -> Settings:
    return settings.with_(extra_tool_env={**settings.extra_tool_env, **values})


# --------------------------------------------------------------------------- happy path


def test_full_pipeline(settings: Settings, make_services: MakeServices, tmp_path: Path, fake_log: Path) -> None:
    svc = make_services(env(settings, FAKE_LOG=str(fake_log)))
    events = record_events(svc)
    song = add_song(svc, tmp_path, seconds=3.0, language="en")
    done = run_pipeline(svc, song.id)
    paths = svc.library.paths(song.id)

    assert done.status == "ready"
    assert {k: v.status for k, v in done.stages.items()} == {k: "done" for k in STAGE_ORDER}
    assert done.stems == list(CANONICAL_STEMS)
    assert done.has_score
    assert done.duration_s == pytest.approx(3.0, abs=1e-3)
    assert done.stages["rhythm"].model == "fake-beats + fake-sections"
    assert done.stages["notes"].message.startswith("piano, guitar, bass")  # type: ignore[union-attr]
    assert (done.stages["score"].message or "").startswith("Built from all results")
    for name in ("beats", "sections", "chords", "key", "melody", "lyrics", "notes.piano", "notes.guitar", "notes.bass"):
        assert paths.analysis(name).is_file(), name
    sep = SeparationFile.model_validate_json(paths.separation.read_text())
    assert sep.stems == {s: f"{s}.wav" for s in CANONICAL_STEMS}
    frames = media.wav_info(paths.audio).frames
    assert sep.num_samples == frames
    for stem in CANONICAL_STEMS:
        assert media.wav_info(paths.stem(stem)).frames == frames
        assert paths.peaks(stem).is_file()
    assert paths.peaks("mix").is_file() and (paths.spectrogram("mix") / "meta.json").is_file()
    score = Score.model_validate_json(paths.score.read_text())
    assert score.song_id == song.id
    # tools were called with the contract's options
    runs = tool_runs(fake_log)
    assert len(runs) == 10
    assert any(r.startswith("vocals lyrics") and "--language en" in r and "--mix" in r for r in runs)
    assert any(r.startswith("separate separate") and "--quality best" in r for r in runs)
    assert any(r.startswith("harmony chords") and "--stems-dir" in r and "--beats" in r for r in runs)
    assert any(r.startswith("harmony key") and "--chords" in r for r in runs)
    # stderr went to the stage logs, staging folders are gone
    log_text = paths.log("rhythm").read_text()
    assert "fake rhythm beats starting" in log_text and "[info] beats running on cpu" in log_text
    assert "==== exit 0" in log_text
    assert not paths.work_dir.exists() or not [p for p in paths.work_dir.iterdir() if not p.name.startswith("._")]

    # events: the score was rebuilt progressively after each analysis stage, statuses moved on
    score_msgs = [e.song.stages["score"].message for e in events if isinstance(e, SongEvent)
                  and e.song.stages["score"].status == "done"]
    for stage in ("rhythm", "separate", "harmony", "melody", "lyrics", "notes"):
        assert any((m or "").startswith(f"Updated after {stage}") for m in score_msgs), stage
    statuses = [e.song.status for e in events if isinstance(e, SongEvent)]
    assert statuses[0] == "queued" and "processing" in statuses and statuses[-1] == "ready"
    progress = [e for e in events if isinstance(e, StageEvent) and e.stage == "separate"]
    assert progress and all(0 <= e.state.progress < 1 for e in progress)
    # song.json on disk matches what the API serves
    assert Song.model_validate_json(paths.song_json.read_text()) == svc.library.get(song.id)


def test_steps_without_a_model_run_without_the_ml_lock(settings: Settings, make_services: MakeServices,
                                                       tmp_path: Path) -> None:
    """The runner asks for the lock per step: model steps wait for scripts/mlrun, `rhythm sections`
    and `harmony key` (CPU-only, about a second) never queue behind a model running elsewhere."""
    svc = make_services(settings)
    calls: list[tuple[str, str, bool]] = []
    original = svc.registry.command

    def command(tool: str, cmd: str, out_dir: Path, args: list[str], *, locked: bool = True) -> list[str]:
        calls.append((tool, cmd, locked))
        return original(tool, cmd, out_dir, args, locked=locked)

    svc.registry.command = command  # type: ignore[method-assign]
    song = add_song(svc, tmp_path)
    assert run_pipeline(svc, song.id).status == "ready"
    assert [c for c in calls if c[0] in ("rhythm", "harmony")] == [
        ("rhythm", "beats", True), ("rhythm", "sections", False),
        ("harmony", "chords", True), ("harmony", "key", False),
    ]
    assert all(locked for tool, _, locked in calls if tool not in ("rhythm", "harmony"))


def test_skip_if_done_and_force(settings: Settings, make_services: MakeServices, tmp_path: Path,
                                fake_log: Path) -> None:
    svc = make_services(env(settings, FAKE_LOG=str(fake_log)))
    song = add_song(svc, tmp_path)
    first = run_pipeline(svc, song.id)
    n = len(tool_runs(fake_log))
    second = run_pipeline(svc, song.id)
    assert len(tool_runs(fake_log)) == n  # nothing re-ran
    for name in STAGE_ORDER:
        if name != "score":
            assert second.stages[name] == first.stages[name], name
    third = run_pipeline(svc, song.id, stages=["harmony"], force=True)
    runs = tool_runs(fake_log)[n:]
    assert [r.split()[1] for r in runs] == ["chords", "key"]
    assert third.stages["harmony"].finished_at != first.stages["harmony"].finished_at
    assert (third.stages["score"].message or "").startswith("Updated after harmony")
    # a stage whose outputs vanished re-runs without force
    svc.library.paths(song.id).analysis("melody").unlink()
    run_pipeline(svc, song.id, stages=["melody", "lyrics"])
    assert [r.split()[1] for r in tool_runs(fake_log)[n + 2 :]] == ["melody"]


def test_four_stem_model_and_stem_set_change(settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    svc = make_services(settings)
    song = add_song(svc, tmp_path)
    done = run_pipeline(svc, song.id)
    paths = svc.library.paths(song.id)
    assert paths.analysis("notes.guitar").is_file()
    svc2_settings = env(settings, FAKE_STEMS="4")
    svc.jobs.registry.settings = svc2_settings  # same server, different tool behaviour
    svc.jobs.settings = svc2_settings
    after = run_pipeline(svc, song.id, stages=["separate", "notes"], force=True)
    assert after.stems == ["vocals", "drums", "bass", "other"]
    assert not paths.stem("guitar").exists() and not paths.peaks("guitar").exists()
    assert not paths.analysis("notes.guitar").exists() and not paths.analysis("notes.piano").exists()
    assert NotesFile.model_validate_json(paths.analysis("notes.bass").read_text()).part == "bass"
    assert after.stages["notes"].status == "done" and done.stems != after.stems


def test_wrong_stem_format_is_conformed(settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    svc = make_services(env(settings, FAKE_SEPARATE_FORMAT="wrong"))
    song = add_song(svc, tmp_path, seconds=2.0)
    done = run_pipeline(svc, song.id, stages=["ingest", "separate"])
    paths = svc.library.paths(song.id)
    assert done.stages["separate"].status == "done"
    frames = media.wav_info(paths.audio).frames
    for stem in done.stems:
        info = media.wav_info(paths.stem(stem))
        assert info.canonical and info.frames == frames
    assert "converted 48000 Hz/2 ch to 44100 Hz/2 ch" in paths.log("separate").read_text()


# --------------------------------------------------------------------------- failures


def test_tool_failures_are_isolated(settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    svc = make_services(env(settings, FAKE_MODE_CHORDS="crash", FAKE_MODE_MELODY="fail",
                            FAKE_MODE_LYRICS="noresult", FAKE_MODE_SECTIONS="wrongname"))
    song = add_song(svc, tmp_path)
    done = run_pipeline(svc, song.id)
    st = done.stages
    assert done.status == "ready"  # usable: the audio and the other results are fine

    assert st["rhythm"].status == "error"
    assert st["rhythm"].message == "1 of 2 steps finished"
    assert "the tool did not write sections.json (it reported: segments.json)" in (st["rhythm"].error or "")

    assert st["harmony"].status == "error"
    assert "RuntimeError: fake crash in chords (the tool exited with code 1)" in (st["harmony"].error or "")
    assert st["harmony"].message == "1 of 2 steps finished"  # key still ran
    paths = svc.library.paths(song.id)
    assert paths.analysis("key").is_file() and not paths.analysis("chords").exists()
    assert "Traceback" in paths.log("harmony").read_text()

    assert st["melody"].status == "error"
    assert st["melody"].error == "fake failure in melody (the tool exited with code 3)"
    assert st["lyrics"].status == "error" and st["lyrics"].error == "the tool finished without reporting a result"
    assert st["separate"].status == "done" and st["notes"].status == "done" and st["score"].status == "done"


def test_invalid_results_are_rejected(settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    svc = make_services(env(settings, FAKE_MODE_KEY="invalid", FAKE_MODE_BEATS="nan", FAKE_MODE_SEPARATE="invalid",
                            FAKE_MODE_TRANSCRIBE="garbage"))
    song = add_song(svc, tmp_path)
    done = run_pipeline(svc, song.id)
    st = done.stages
    assert "key.json does not match the KeyFile contract: tool: Field required" in (st["harmony"].error or "")
    assert "beats.json is not valid JSON" in (st["rhythm"].error or "")
    assert "sections: needs beats.json, which is missing" in (st["rhythm"].error or "")
    assert st["separate"].status == "error" and "SeparationFile contract" in (st["separate"].error or "")
    assert st["melody"].status == "skipped" and st["melody"].message == "Needs the vocals stem (run separation first)"
    assert st["notes"].status == "skipped"
    paths = svc.library.paths(song.id)
    assert not paths.analysis("key").exists() and not paths.separation.exists() and done.stems == []


def test_missing_tools_are_skipped(settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    tools = copy_tools(tmp_path / "tools", ["rhythm", "harmony"])
    svc = make_services(settings.with_(tools_dir=tools))
    song = add_song(svc, tmp_path)
    done = run_pipeline(svc, song.id)
    st = done.stages
    assert st["rhythm"].status == "done" and st["harmony"].status == "done"
    assert st["separate"].status == "skipped"
    assert (st["separate"].message or "").startswith("The separate tool is not installed")
    assert st["melody"].status == "skipped" and st["lyrics"].status == "skipped" and st["notes"].status == "skipped"
    assert st["score"].status == "done" and done.has_score and done.status == "ready"


def test_ingest_failure_skips_everything(settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    svc = make_services(settings)
    song = add_song(svc, tmp_path)
    original = svc.library.paths(song.id).original()
    assert original is not None
    original.write_bytes(b"corrupted, no longer audio" * 50)
    done = run_pipeline(svc, song.id)
    assert done.status == "error"
    assert done.stages["ingest"].status == "error"
    assert done.stages["ingest"].error and "readable" in done.stages["ingest"].error
    for name in ("rhythm", "separate", "harmony", "melody", "lyrics", "notes", "score"):
        assert done.stages[name].status == "skipped", name
        assert "ingest" in (done.stages[name].message or "")


# --------------------------------------------------------------------------- cancel + timeouts


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def _reaped_or_zombie(pid: int) -> bool:
    """True once the process is gone (or a zombie waiting to be reaped by its parent)."""
    if not _alive(pid):
        return True
    import subprocess

    out = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return out.startswith("Z") or out == ""


def test_cancel_kills_the_process_group(settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    pidfile = tmp_path / "pids"
    svc = make_services(env(settings, FAKE_MODE_SEPARATE="hang", FAKE_PIDFILE=str(pidfile)))
    song = add_song(svc, tmp_path)
    svc.jobs.submit(song.id)
    wait_for(pidfile.exists, timeout=30)
    tool_pid, child_pid = map(int, pidfile.read_text().split())
    assert svc.library.get(song.id).stages["separate"].status == "running"
    assert svc.jobs.activity(song.id) == "running"

    after = svc.jobs.cancel(song.id, wait_s=15)
    assert svc.jobs.wait_idle(15)
    assert after.status == "ready"
    st = svc.library.get(song.id).stages
    assert st["separate"].status == "error" and st["separate"].error == "Cancelled"
    for name in ("harmony", "melody", "lyrics", "notes"):
        assert st[name].status == "pending" and st[name].message == "Cancelled", name
    assert st["rhythm"].status == "done"
    # the score built after rhythm stays
    assert st["score"].status == "done" and (st["score"].message or "").startswith("Updated after rhythm")
    wait_for(lambda: _reaped_or_zombie(tool_pid) and _reaped_or_zombie(child_pid), timeout=10)
    assert not svc.library.paths(song.id).work_dir.exists() or not [
        p for p in svc.library.paths(song.id).work_dir.iterdir() if not p.name.startswith("._")]


def test_cancel_of_a_forced_rerun_keeps_previous_results(settings: Settings, make_services: MakeServices,
                                                         tmp_path: Path) -> None:
    svc = make_services(settings)
    song = add_song(svc, tmp_path)
    first = run_pipeline(svc, song.id)
    pidfile = tmp_path / "pids"
    hanging = env(settings, FAKE_MODE_CHORDS="hang", FAKE_PIDFILE=str(pidfile))
    svc.jobs.settings = hanging
    svc.jobs.submit(song.id, ["harmony", "melody"], force=True)
    wait_for(pidfile.exists, timeout=30)
    svc.jobs.cancel(song.id, wait_s=15)
    st = svc.library.get(song.id).stages
    assert st["harmony"].status == "done" and st["harmony"].message == KEPT_PREVIOUS
    assert st["melody"] == first.stages["melody"]  # never started: old record restored
    assert svc.library.get(song.id).status == "ready"


def test_cancel_queued_job(settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    pidfile = tmp_path / "pids"
    svc = make_services(env(settings, FAKE_MODE_BEATS="hang", FAKE_PIDFILE=str(pidfile)))
    a = add_song(svc, tmp_path, name="A.wav")
    b = add_song(svc, tmp_path, name="B.wav")
    svc.jobs.submit(a.id)
    queued = svc.jobs.submit(b.id)
    assert queued.status == "queued"
    wait_for(pidfile.exists, timeout=30)
    after = svc.jobs.cancel(b.id)
    assert after.status == "error"  # never ingested
    assert after.stages["ingest"].message == "Cancelled"
    assert svc.jobs.activity(b.id) is None and svc.jobs.activity(a.id) == "running"
    svc.jobs.cancel(a.id, wait_s=15)
    assert svc.jobs.wait_idle(15)


def test_run_timeout(settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    # separate's budget is (900 + 15 * 2 s) * scale ~= 1 s after its first output line
    svc = make_services(env(settings.with_(timeout_scale=0.001), FAKE_MODE_SEPARATE="hang"))
    song = add_song(svc, tmp_path, seconds=2.0)
    done = run_pipeline(svc, song.id, stages=["ingest", "separate", "harmony"])
    assert done.stages["separate"].status == "error"
    assert (done.stages["separate"].error or "").startswith("timed out after")
    assert done.stages["harmony"].status == "done"
    assert "stopping the tool" in svc.library.paths(song.id).log("separate").read_text()


def test_startup_timeout(settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    svc = make_services(env(settings.with_(startup_timeout_s=1.0), FAKE_MODE_BEATS="silent"))
    song = add_song(svc, tmp_path, seconds=1.5)
    done = run_pipeline(svc, song.id, stages=["ingest", "rhythm"])
    assert "no output from the rhythm tool within 1 s" in (done.stages["rhythm"].error or "")


# --------------------------------------------------------------------------- restarts


def test_crash_recovery_marks_interrupted_and_resumes(settings: Settings, make_services: MakeServices,
                                                      tmp_path: Path, fake_log: Path) -> None:
    s = env(settings, FAKE_LOG=str(fake_log))
    svc = make_services(s)
    song = add_song(svc, tmp_path)
    run_pipeline(svc, song.id, stages=["ingest"])
    svc.stop()
    # simulate a crash in the middle of 'separate': running on disk, more stages pending, queue mirrored
    path = svc.library.paths(song.id).song_json
    doc = json.loads(path.read_text())
    doc["status"] = "processing"
    doc["stages"]["separate"].update(status="running", progress=0.4, message="Separating")
    for name in ("harmony", "melody"):
        doc["stages"][name].update(status="pending", message="Queued")
    path.write_text(json.dumps(doc))
    (s.data_dir / "queue.json").write_text(json.dumps(
        {"version": 1, "jobs": [{"song_id": song.id, "stages": ["separate", "harmony", "melody"], "forced": []}]}))

    svc2 = make_services(s)
    assert svc2.jobs.wait_idle(60)
    after = svc2.library.get(song.id)
    assert after.stages["separate"].status == "error" and after.stages["separate"].error == INTERRUPTED
    assert after.stages["harmony"].status == "done"  # resumed
    assert after.stages["melody"].status == "skipped"  # no vocals stem: separate was interrupted
    assert after.status == "ready"
    assert not any(r.startswith("separate") for r in tool_runs(fake_log))
    assert not (s.data_dir / "queue.json").exists()


def test_graceful_stop_resumes_interrupted_stage(settings: Settings, make_services: MakeServices,
                                                 tmp_path: Path) -> None:
    pidfile = tmp_path / "pids"
    svc = make_services(env(settings, FAKE_MODE_SEPARATE="hang", FAKE_PIDFILE=str(pidfile)))
    song = add_song(svc, tmp_path)
    svc.jobs.submit(song.id, force=True)
    wait_for(pidfile.exists, timeout=30)
    svc.stop()
    stopped = Song.model_validate_json(svc.library.paths(song.id).song_json.read_text())
    assert stopped.status == "processing"
    assert stopped.stages["separate"].status == "pending" and stopped.stages["separate"].message == RESUME_MESSAGE
    queue = json.loads((settings.data_dir / "queue.json").read_text())
    assert queue["jobs"][0]["stages"][0] == "separate" and "separate" in queue["jobs"][0]["forced"]

    svc2 = make_services(settings)  # tools behave normally now
    assert svc2.jobs.wait_idle(60)
    after = svc2.library.get(song.id)
    assert after.status == "ready"
    assert all(after.stages[n].status == "done" for n in STAGE_ORDER)


def test_second_server_on_same_data_dir_is_refused(settings: Settings, make_services: MakeServices) -> None:
    from overtone.services import DataDirInUse

    make_services(settings)
    with pytest.raises(DataDirInUse, match="already using"):
        Services.build(settings).start()


# --------------------------------------------------------------------------- dependency rules


def _commands(runs: list[str]) -> list[str]:
    """``"<tool> <command>"`` (+ ``--part``) for each tool run."""
    out = []
    for r in runs:
        words = r.split()
        part = f" {words[words.index('--part') + 1]}" if "--part" in words else ""
        out.append(f"{words[0]} {words[1]}{part}")
    return out


def test_new_stem_set_reruns_the_stages_that_use_the_stems(settings: Settings, make_services: MakeServices,
                                                           tmp_path: Path, fake_log: Path) -> None:
    """Fast (4 stems) -> best (6 stems), re-running only `separate` (the Properties panel's
    "Re-run" button): the new guitar/piano stems get transcribed and everything computed from the
    old stems is recomputed, instead of staying stale."""
    svc = make_services(env(settings, FAKE_LOG=str(fake_log), FAKE_STEMS="4", FAKE_SEPARATE_MODEL="htdemucs"))
    song = add_song(svc, tmp_path)
    first = run_pipeline(svc, song.id)
    paths = svc.library.paths(song.id)
    assert first.stems == ["vocals", "drums", "bass", "other"] and not paths.analysis("notes.piano").exists()
    events = record_events(svc)
    best = env(settings, FAKE_LOG=str(fake_log), FAKE_STEMS="6", FAKE_SEPARATE_MODEL="bs_roformer_sw")
    svc.jobs.settings = svc.jobs.registry.settings = best
    n = len(tool_runs(fake_log))
    after = run_pipeline(svc, song.id, stages=["separate"], force=True)

    assert _commands(tool_runs(fake_log)[n:]) == [
        "separate separate", "harmony chords", "harmony key", "vocals melody", "vocals lyrics",
        "notes transcribe piano", "notes transcribe guitar", "notes transcribe bass"]
    assert after.stems == list(CANONICAL_STEMS)
    for part in ("piano", "guitar", "bass"):
        assert paths.analysis(f"notes.{part}").is_file(), part
    for name in ("harmony", "melody", "lyrics", "notes"):
        assert after.stages[name].status == "done", name
        assert after.stages[name].finished_at > first.stages[name].finished_at, name  # type: ignore[operator]
    assert after.stages["rhythm"] == first.stages["rhythm"]  # does not use the stems
    queued = {e.song.stages[n].message for e in events if isinstance(e, SongEvent)
              for n in ("melody", "notes") if e.song.stages[n].status == "pending"}
    assert "Queued: the stems changed" in queued
    assert Score.model_validate_json(paths.score.read_text()).parts.keys() >= {"piano", "guitar", "bass"}


def test_same_stems_again_do_not_ripple(settings: Settings, make_services: MakeServices, tmp_path: Path,
                                        fake_log: Path) -> None:
    """Re-running separation with the same model yields the same stems: nothing else re-runs."""
    svc = make_services(env(settings, FAKE_LOG=str(fake_log)))
    song = add_song(svc, tmp_path)
    first = run_pipeline(svc, song.id)
    n = len(tool_runs(fake_log))
    after = run_pipeline(svc, song.id, stages=["separate"], force=True)
    assert _commands(tool_runs(fake_log)[n:]) == ["separate separate"]
    assert after.stages["melody"] == first.stages["melody"] and after.stages["notes"] == first.stages["notes"]


def test_new_beat_grid_reruns_harmony(settings: Settings, make_services: MakeServices, tmp_path: Path,
                                      fake_log: Path) -> None:
    svc = make_services(env(settings, FAKE_LOG=str(fake_log)))
    song = add_song(svc, tmp_path)
    run_pipeline(svc, song.id)
    n = len(tool_runs(fake_log))
    run_pipeline(svc, song.id, stages=["rhythm"], force=True)  # same beats: chords stay valid
    assert _commands(tool_runs(fake_log)[n:]) == ["rhythm beats", "rhythm sections"]
    changed = env(settings, FAKE_LOG=str(fake_log), FAKE_BEAT_S="0.25")
    svc.jobs.settings = svc.jobs.registry.settings = changed
    n = len(tool_runs(fake_log))
    after = run_pipeline(svc, song.id, stages=["rhythm"], force=True)
    assert _commands(tool_runs(fake_log)[n:]) == ["rhythm beats", "rhythm sections", "harmony chords", "harmony key"]
    assert after.stages["harmony"].status == "done" and after.stages["melody"].status == "done"


def test_a_step_that_reruns_takes_the_steps_reading_its_output_along(
        settings: Settings, make_services: MakeServices, tmp_path: Path, fake_log: Path) -> None:
    """key.json is computed from chords.json (sections.json from beats.json): when only the first
    file is missing, both steps run, so the second is not left describing old results."""
    svc = make_services(env(settings, FAKE_LOG=str(fake_log)))
    song = add_song(svc, tmp_path)
    run_pipeline(svc, song.id)
    paths = svc.library.paths(song.id)
    paths.analysis("chords").unlink()
    paths.analysis("beats").unlink()
    n = len(tool_runs(fake_log))
    run_pipeline(svc, song.id, stages=["rhythm", "harmony"])
    assert _commands(tool_runs(fake_log)[n:]) == ["rhythm beats", "rhythm sections", "harmony chords", "harmony key"]
    paths.analysis("key").unlink()  # the later step alone: only it runs
    n = len(tool_runs(fake_log))
    run_pipeline(svc, song.id, stages=["harmony"])
    assert _commands(tool_runs(fake_log)[n:]) == ["harmony key"]
    assert svc.library.get(song.id).stages["harmony"].model == "fake-chords + fake-key"  # all its outputs


def test_missing_stem_peaks_are_rebuilt_without_separating_again(
        settings: Settings, make_services: MakeServices, tmp_path: Path, fake_log: Path) -> None:
    svc = make_services(env(settings, FAKE_LOG=str(fake_log)))
    song = add_song(svc, tmp_path)
    first = run_pipeline(svc, song.id)
    paths = svc.library.paths(song.id)
    paths.peaks("vocals").unlink()
    n = len(tool_runs(fake_log))
    after = run_pipeline(svc, song.id)
    assert tool_runs(fake_log)[n:] == []  # minutes of separation saved
    assert paths.peaks("vocals").is_file()
    assert after.stages["separate"] == first.stages["separate"] and after.stems == first.stems


# --------------------------------------------------------------------------- tool process robustness


def test_tool_that_lingers_after_its_result_is_stopped_and_its_results_kept(
        settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    pidfile = tmp_path / "pids"
    svc = make_services(env(settings.with_(result_exit_grace_s=1.0), FAKE_MODE_KEY="linger",
                            FAKE_PIDFILE=str(pidfile)))
    song = add_song(svc, tmp_path, seconds=1.5)
    done = run_pipeline(svc, song.id, stages=["ingest", "harmony"])
    assert done.stages["harmony"].status == "done", done.stages["harmony"]
    paths = svc.library.paths(song.id)
    assert paths.analysis("key").is_file()
    assert "reported its result but was still running" in paths.log("harmony").read_text()
    tool_pid = int(pidfile.read_text().split()[0])
    wait_for(lambda: _reaped_or_zombie(tool_pid), timeout=10)


def test_silent_tool_is_shown_as_waiting(settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    """Before its first output a tool is usually queued on the machine-wide ML lock: say so."""
    svc = make_services(env(settings, FAKE_START_DELAY="4"))
    events = record_events(svc)
    song = add_song(svc, tmp_path, seconds=1.0)
    run_pipeline(svc, song.id, stages=["ingest", "melody", "rhythm"])
    msgs = [e.state.message for e in events if isinstance(e, StageEvent) and e.stage == "rhythm"]
    assert any((m or "").startswith("beats: waiting to start") for m in msgs), msgs
    assert svc.library.get(song.id).stages["rhythm"].status == "done"


def test_worker_survives_a_failing_status_update(settings: Settings, make_services: MakeServices,
                                                 tmp_path: Path) -> None:
    svc = make_services(settings)
    a = add_song(svc, tmp_path, name="A.wav")
    b = add_song(svc, tmp_path, name="B.wav")
    original = svc.jobs._refresh_status
    calls: list[str] = []

    def flaky(song_id: str):  # type: ignore[no-untyped-def]
        calls.append(song_id)
        if len(calls) == 2:  # the bookkeeping after A's job, e.g. a full disk
            raise OSError(28, "No space left on device")
        return original(song_id)

    svc.jobs._refresh_status = flaky  # type: ignore[method-assign]
    svc.jobs.submit(a.id, ["ingest"])
    svc.jobs.submit(b.id, ["ingest"])
    assert svc.jobs.wait_idle(30)
    assert svc.jobs.running  # the worker thread is still alive
    assert svc.library.get(b.id).stages["ingest"].status == "done"


def test_cancel_after_the_stems_are_swapped_in_keeps_a_consistent_record(
        settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    """Once the new stems are in place, a cancel no longer leaves peaks missing and song.stems
    stale (which made the stage look unfinished and forced a full re-separation)."""
    svc = make_services(settings)
    song = add_song(svc, tmp_path)
    run_pipeline(svc, song.id, stages=["ingest"])
    original = svc.derived.peaks_path

    def cancel_then_compute(paths, name, *, force=False):  # type: ignore[no-untyped-def]
        job = svc.jobs._current
        if name != "mix" and job is not None:
            job.token.cancel()  # the user's cancel lands while the stem peaks are computed
        return original(paths, name, force=force)

    svc.derived.peaks_path = cancel_then_compute  # type: ignore[method-assign]
    svc.jobs.submit(song.id, ["separate", "melody"])
    assert svc.jobs.wait_idle(30)
    after = svc.library.get(song.id)
    paths = svc.library.paths(song.id)
    assert after.stages["separate"].status == "done"
    assert after.stems == list(CANONICAL_STEMS)
    assert all(paths.peaks(s).is_file() for s in CANONICAL_STEMS)
    assert after.stages["melody"].status == "pending" and after.stages["melody"].message == "Cancelled"


def test_cancel_after_the_stems_changed_says_which_results_are_old(
        settings: Settings, make_services: MakeServices, tmp_path: Path) -> None:
    svc = make_services(env(settings, FAKE_STEMS="4"))
    song = add_song(svc, tmp_path)
    first = run_pipeline(svc, song.id)
    pidfile = tmp_path / "pids"
    best = env(settings, FAKE_STEMS="6", FAKE_SEPARATE_MODEL="bs_roformer_sw", FAKE_MODE_CHORDS="hang",
               FAKE_PIDFILE=str(pidfile))
    svc.jobs.settings = svc.jobs.registry.settings = best
    svc.jobs.submit(song.id, ["separate"], force=True)
    wait_for(pidfile.exists, timeout=30)  # separation done, the re-run of harmony is under way
    svc.jobs.cancel(song.id, wait_s=15)
    st = svc.library.get(song.id).stages
    assert st["separate"].status == "done"
    for name in ("harmony", "melody", "lyrics"):
        assert st[name].status == "done" and st[name].finished_at == first.stages[name].finished_at, name
        assert st[name].message == ("Cancelled: kept earlier results that predate the current stems; "
                                    "re-run to update"), name


def test_first_separation_lets_the_skipped_stages_run(settings: Settings, make_services: MakeServices,
                                                      tmp_path: Path, fake_log: Path) -> None:
    """The separate tool was installed after the song was analysed: running separation alone
    also runs the stages that were skipped for lack of stems, and chords get the stems."""
    without = copy_tools(tmp_path / "tools", ["rhythm", "harmony", "vocals", "notes"])
    svc = make_services(env(settings.with_(tools_dir=without), FAKE_LOG=str(fake_log)))
    song = add_song(svc, tmp_path)
    first = run_pipeline(svc, song.id)
    assert [first.stages[n].status for n in ("separate", "melody", "lyrics", "notes")] == ["skipped"] * 4
    complete = env(settings, FAKE_LOG=str(fake_log))  # all tools, including separate
    svc.jobs.settings = svc.jobs.registry.settings = complete
    events = record_events(svc)
    n = len(tool_runs(fake_log))
    after = run_pipeline(svc, song.id, stages=["separate"])
    assert _commands(tool_runs(fake_log)[n:]) == [
        "separate separate", "harmony chords", "harmony key", "vocals melody", "vocals lyrics",
        "notes transcribe piano", "notes transcribe guitar", "notes transcribe bass"]
    assert all(after.stages[n].status == "done" for n in ("separate", "harmony", "melody", "lyrics", "notes"))
    assert "--stems-dir" in tool_runs(fake_log)[n + 1]
    queued = {e.song.stages["melody"].message for e in events if isinstance(e, SongEvent)
              and e.song.stages["melody"].status == "pending"}
    assert queued == {"Queued: the stems are ready"}
