"""Lyrics: audio source choice, Whisper output conversion, the document, and real runs (slow)."""

from __future__ import annotations

import json

import numpy as np
import pytest
import soundfile as sf
from conftest import FIXTURES, ROOT, TEST_SONGS, load_schema, run_tool, whisper_installed

from overtone_vocals import lyrics, textfilter, vad
from overtone_vocals.audio import Audio
from overtone_vocals.evaluate import wer


def audio(x: np.ndarray) -> Audio:
    return Audio(samples=x.astype(np.float32), sample_rate=16000, source_rate=44100, source_frames=len(x))


def test_choose_source():
    v = audio(np.full(10, 0.5))
    m = audio(np.full(10, 1.5))  # accompaniment = mix - vocals = 1.0
    x, label = lyrics.choose_source(v, None, lyrics.LyricsOptions(source="auto"))
    assert np.allclose(x, 0.5) and label == "vocals stem"
    x, _ = lyrics.choose_source(v, m, lyrics.LyricsOptions(source="mix"))
    assert np.allclose(x, 1.5)
    x, label = lyrics.choose_source(v, m, lyrics.LyricsOptions(source="auto", blend_db=20.0))
    assert np.allclose(x, 0.6) and "-20 dB" in label
    with pytest.raises(ValueError):
        lyrics.choose_source(v, None, lyrics.LyricsOptions(source="mix"))
    # a mix of a different length is cut or padded to the stem's timeline
    x, _ = lyrics.choose_source(v, audio(np.full(7, 1.5)), lyrics.LyricsOptions(source="mix"))
    assert len(x) == 10 and x[-1] == 0.0


def test_to_segments_offsets_and_clamps():
    chunk = vad.Chunk(start=10.0, end=20.0, spans=[(10.0, 20.0)])
    result = {"segments": [
        {"start": 0.5, "end": 3.0, "avg_logprob": -0.2, "no_speech_prob": 0.01, "compression_ratio": 1.3,
         "temperature": 0.0,
         "words": [{"word": " Hello", "start": 0.5, "end": 0.9, "probability": 0.9},
                   {"word": " world.", "start": 0.9, "end": 12.0, "probability": float("nan")},
                   {"word": "  ", "start": 1.0, "end": 1.1, "probability": 0.5}]},
        {"start": 4.0, "end": 5.0, "words": []},
    ]}
    segs = lyrics.to_segments(result, chunk)
    assert len(segs) == 1
    w = segs[0].words
    assert [x.text for x in w] == ["Hello", "world."]
    assert w[0].start == pytest.approx(10.5) and w[1].end == 20.0  # clamped to the chunk
    assert w[1].prob == 0.0


def test_document_matches_contract():
    seg = textfilter.Segment(start=1.0, end=2.0, words=[
        textfilter.Word(1.0, 1.4, "Oh,", 0.8, support=1.0), textfilter.Word(1.4, 2.0, "baby", 0.6, support=0.0)])
    doc = lyrics.build_document([seg], "en", "mps", 12.3456)
    parsed = load_schema().LyricsFile.model_validate(doc)
    assert parsed.language == "en"
    assert parsed.segments[0].text == "Oh, baby"
    assert [w.confidence for w in parsed.segments[0].words] == [0.8, 0.3]  # no vocals under "baby"
    assert parsed.tool.model == "mlx-community/whisper-large-v3-turbo" and parsed.tool.elapsed_s == 12.346


def excerpt_stem() -> tuple[str, str]:
    """(vocals, mix) for the 30 s excerpt: the separated stem if a previous run left one, else the mix."""
    mix = TEST_SONGS / "excerpt_30s.wav"
    stem = ROOT / ".cache" / "vocals" / "songs" / "excerpt" / "stems" / "vocals.wav"
    return (str(stem) if stem.is_file() else str(mix)), str(mix)


needs_whisper = pytest.mark.skipif(not whisper_installed(), reason="Whisper weights not installed (run setup)")
needs_excerpt = pytest.mark.skipif(not (TEST_SONGS / "excerpt_30s.wav").is_file(),
                                   reason="run scripts/fetch-test-songs.sh first")


@pytest.mark.slow
@needs_whisper
@needs_excerpt
def test_lyrics_on_real_excerpt(out_dir):
    vocals, mix = excerpt_stem()
    rc, events, stderr = run_tool("lyrics", "--input", vocals, "--mix", mix, "--out", str(out_dir), "--no-download")
    assert rc == 0, stderr
    assert events[-1] == {"event": "result", "files": [str(out_dir / "lyrics.json")]}
    doc = json.loads((out_dir / "lyrics.json").read_text())
    parsed = load_schema().LyricsFile.model_validate(doc)
    assert parsed.language == "en"  # detected
    reference = " ".join(line["text"] for line in json.loads((TEST_SONGS / "excerpt_30s.json").read_text())["lines"])
    hyp = " ".join(w.text for s in parsed.segments for w in s.words)
    score = wer(reference, hyp)
    assert score["wer"] < 0.3, (score, hyp)
    words = [w for s in parsed.segments for w in s.words]
    assert all(0.0 <= w.start <= w.end <= 30.0 for w in words)
    assert all(a.start <= b.start for a, b in zip(words, words[1:]))
    assert all(0.0 <= w.confidence <= 1.0 for w in words)


@pytest.mark.slow
@needs_whisper
def test_no_lyrics_invented_for_wordless_vocals(out_dir):
    # The synthetic fixture's "vocals" are a wordless "ooh" voice: no lyrics should come out.
    stem = FIXTURES / "synth_pop" / "stems" / "vocals.flac"
    rc, events, stderr = run_tool("lyrics", "--input", str(stem), "--out", str(out_dir), "--language", "en",
                                  "--no-download")
    assert rc == 0, stderr
    doc = json.loads((out_dir / "lyrics.json").read_text())
    n_words = sum(len(s["words"]) for s in doc["segments"])
    assert n_words <= 6, doc["segments"]


@pytest.mark.slow
@needs_whisper
def test_no_lyrics_from_an_instrument(out_dir):
    # A piano stem in place of the vocals (bad separation): Whisper must not invent a song.
    piano = FIXTURES / "synth_pop" / "stems" / "piano.flac"
    data, sr = sf.read(str(piano), dtype="float32")
    rc, events, stderr = run_tool("lyrics", "--input", str(piano), "--out", str(out_dir), "--language", "en",
                                  "--no-download")
    assert rc == 0, stderr
    doc = json.loads((out_dir / "lyrics.json").read_text())
    n_words = sum(len(s["words"]) for s in doc["segments"])
    assert n_words <= 6, doc["segments"]
    assert len(data) / sr > 50  # the whole 57 s song was offered


def test_normalize_language():
    assert lyrics.normalize_language(None) is None
    assert lyrics.normalize_language("") is None
    assert lyrics.normalize_language("auto") is None
    assert lyrics.normalize_language("en") == "en"
    assert lyrics.normalize_language("EN-us") == "en"
    assert lyrics.normalize_language("pt_BR") == "pt"
    assert lyrics.normalize_language("English") == "en"
    assert lyrics.normalize_language("german") == "de"
    with pytest.raises(ValueError):
        lyrics.normalize_language("klingon")


def test_to_segments_keeps_whisper_spacing():
    chunk = vad.Chunk(start=0.0, end=10.0, spans=[(0.0, 10.0)])
    result = {"segments": [{"words": [{"word": "君", "start": 0.1, "end": 0.3, "probability": 0.9},
                                      {"word": "の", "start": 0.3, "end": 0.5, "probability": 0.9},
                                      {"word": " Baby", "start": 0.6, "end": 0.9, "probability": 0.9}]},
                           {"words": [{"word": " Hello", "start": 2.0, "end": 2.3, "probability": 0.9},
                                      {"word": " world.", "start": 2.3, "end": 2.8, "probability": 0.9}]}]}
    segs = lyrics.to_segments(result, chunk)
    doc = lyrics.build_document(segs, "ja", "mps", 1.0)
    assert [s["text"] for s in doc["segments"]] == ["君の Baby", "Hello world."]
    assert [w["text"] for w in doc["segments"][0]["words"]] == ["君", "の", "Baby"]


@pytest.mark.parametrize("code,expected", [("eng", "en"), ("deu", "de"), ("ger", "de"), ("fra", "fr"),
                                           ("nb-NO", "no"), ("nob", "no"), ("fil", "tl"), ("iw", "he"),
                                           ("jv", "jw"), ("zh-Hant", "zh"), ("cmn", "zh"), ("yue", "yue"),
                                           ("haw", "haw"), ("pt_BR", "pt"), ("spa-MX", "es")])
def test_normalize_language_accepts_iso_639_2_and_legacy_codes(code, expected):
    assert lyrics.normalize_language(code) == expected


def test_every_alias_maps_to_a_whisper_language():
    from mlx_whisper.tokenizer import LANGUAGES

    assert set(lyrics._LANGUAGE_ALIASES.values()) <= set(LANGUAGES)


def test_window_progress_reaches_the_stage_progress(monkeypatch):
    # mlx-whisper reports progress through tqdm only; the shim forwards each window's share.
    import importlib
    import sys

    import mlx_whisper

    module = importlib.import_module("mlx_whisper.transcribe")
    real_tqdm = module.tqdm

    def fake_transcribe(audio, **kwargs):
        with sys.modules["mlx_whisper.transcribe"].tqdm.tqdm(total=3000, unit="frames", disable=True) as bar:
            bar.update(1000)
            bar.update(2500)  # Whisper may overshoot on its last window
        return {"segments": []}

    monkeypatch.setattr(mlx_whisper, "transcribe", fake_transcribe)
    seen: list[float] = []
    out = lyrics._transcribe_chunk(np.zeros(16000, dtype=np.float32), ROOT, "en", False, lyrics.LyricsOptions(),
                                   seen.append)
    assert out == {"segments": []}
    assert seen == [pytest.approx(1 / 3), 1.0]
    assert module.tqdm is real_tqdm  # restored

    def failing(audio, **kwargs):
        raise RuntimeError("boom")

    monkeypatch.setattr(mlx_whisper, "transcribe", failing)
    with pytest.raises(RuntimeError):
        lyrics._transcribe_chunk(np.zeros(10, dtype=np.float32), ROOT, "en", False, lyrics.LyricsOptions(), seen.append)
    assert module.tqdm is real_tqdm  # restored after an error too
