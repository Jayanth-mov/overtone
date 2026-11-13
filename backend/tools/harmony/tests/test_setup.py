"""setup's self-test: it must catch models that run but hear the wrong chords."""

from __future__ import annotations

import io
import json

import numpy as np
import pytest

from overtone_harmony import __main__ as cli
from overtone_harmony import models, weights
from overtone_harmony.decode import FrameScores
from overtone_harmony.events import EventStream


def _fake_scores(first: str, second: str, n: int = 40) -> FrameScores:
    labels = ["N", "C:maj", "G:maj", "C:min"]
    logits = np.full((n, len(labels)), -5.0)
    logits[: n // 2, labels.index(first)] = 0.0
    logits[n // 2:, labels.index(second)] = 0.0
    logpost = logits - np.log(np.exp(logits).sum(axis=1, keepdims=True))
    return FrameScores(labels, np.arange(n) * 0.1, logpost, logpost, 0.1, "fake")


@pytest.fixture
def fake_models(monkeypatch, workdir):
    heard = {"ismir2019": ("C:maj", "G:maj"), "btc": ("C:maj", "G:maj")}
    monkeypatch.setattr(weights, "require", lambda models_dir, model: [workdir / f"{model}.bin"])
    monkeypatch.setattr(models, "ismir2019_scores", lambda y, paths, device: _fake_scores(*heard["ismir2019"]))
    monkeypatch.setattr(models, "btc_scores", lambda y, path, device: _fake_scores(*heard["btc"]))
    return heard


def _events() -> tuple[EventStream, io.StringIO]:
    buf = io.StringIO()
    return EventStream(buf), buf


def test_self_test_passes_when_both_models_hear_c_then_g(fake_models, workdir):
    events, buf = _events()
    cli._self_test(workdir, events)
    log = [json.loads(line) for line in buf.getvalue().splitlines()]
    assert "ismir2019 -> C:maj, G:maj" in log[-1]["message"] and "btc -> C:maj, G:maj" in log[-1]["message"]


@pytest.mark.parametrize("model, heard", [("btc", ("C:maj", "C:maj")), ("ismir2019", ("N", "G:maj"))])
def test_self_test_fails_when_a_model_hears_the_wrong_chords(fake_models, workdir, model, heard):
    fake_models[model] = heard
    events, _ = _events()
    with pytest.raises(RuntimeError, match=f"self-test failed.*{model} heard"):
        cli._self_test(workdir, events)


def test_self_test_accepts_another_quality_on_the_right_root(fake_models, workdir):
    fake_models["btc"] = ("C:min", "G:maj")  # roots are what matter on this synthetic signal
    events, _ = _events()
    cli._self_test(workdir, events)
