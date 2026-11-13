"""``vocals lyrics``: Whisper large-v3-turbo on MLX, word timestamps -> ``lyrics.json`` (LyricsFile).

Steps:

1. **Where is someone singing?**  Vocal activity from the vocals stem's energy
   (:mod:`.vad`), padded and merged into regions.  Nothing outside them is transcribed.
2. **What does Whisper hear?**  ``--source`` picks the audio inside those regions: the
   vocals stem, the mix (``--mix``), or a blend of the stem with the accompaniment turned
   down (the default when a mix is given; see the README for the comparison).
3. **Language.**  ``--language`` if given, else detected on the first 30 s of singing (not
   on the start of the file, which is often an instrumental intro).
4. **Transcription.**  Regions are packed into chunks of at most one Whisper window; the
   gaps between regions are silenced.  Hallucination guards: ``condition_on_previous_text``
   off (no copying of earlier lines into later windows), the no-speech, log-probability and
   compression-ratio thresholds with temperature fallback, and Whisper's own
   ``hallucination_silence_threshold``.
5. **Clean-up** (:mod:`.textfilter`): annotations, stock phrases, words sung into silence,
   loops, squashed words; segments split at long pauses.

Output (spec §4.2)::

    {"tool": {...}, "language": "en",
     "segments": [{"start", "end", "text", "words": [{"start", "end", "text", "confidence"}]}]}
"""

from __future__ import annotations

import sys
import time
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import models, textfilter, vad
from .audio import Audio, load_mono
from .protocol import Protocol, eprint
from .results import tool_info, write_json

RESULT_FILE = "lyrics.json"
SAMPLE_RATE = 16000
LANG_DETECT_S = 30.0


@dataclass
class LyricsOptions:
    language: str | None = None
    source: str = "auto"  # auto | vocals | mix | blend
    blend_db: float = 12.0  # how far the accompaniment is turned down in the blend
    device: str = "auto"  # auto | mps | cpu
    allow_download: bool = True
    # Whisper decoding
    temperatures: tuple[float, ...] = (0.0, 0.2, 0.4, 0.6, 0.8, 1.0)
    # Whisper uses 2.4 for speech; a chorus sung twice in one window already reaches ~2.5, and
    # a fallback to sampling at high temperature does more harm than good there.  Real loops
    # score far higher, and textfilter cuts what slips through.
    compression_ratio_threshold: float = 3.0
    logprob_threshold: float = -1.0
    no_speech_threshold: float = 0.6
    hallucination_silence_threshold: float = 2.0
    chunk_s: float = 28.0


# ISO 639-2/T, 639-2/B and 639-3 codes, and retired or regional 639-1 codes, of the languages
# Whisper knows, mapped to Whisper's own codes.  The backend accepts any 2-3 letter code with an
# optional region ("eng", "deu", "nb-NO", "fil", "zh-Hant"); without this, "eng" would fail the stage.
_LANGUAGE_ALIASES = {
    "eng": "en", "zho": "zh", "chi": "zh", "cmn": "zh", "deu": "de", "ger": "de", "spa": "es", "rus": "ru",
    "kor": "ko", "fra": "fr", "fre": "fr", "jpn": "ja", "por": "pt", "tur": "tr", "pol": "pl", "cat": "ca",
    "nld": "nl", "dut": "nl", "ara": "ar", "swe": "sv", "ita": "it", "ind": "id", "in": "id", "hin": "hi",
    "fin": "fi", "vie": "vi", "heb": "he", "iw": "he", "ukr": "uk", "ell": "el", "gre": "el", "msa": "ms",
    "may": "ms", "zsm": "ms", "ces": "cs", "cze": "cs", "ron": "ro", "rum": "ro", "mo": "ro", "dan": "da",
    "hun": "hu", "tam": "ta", "nor": "no", "nb": "no", "nob": "no", "tha": "th", "urd": "ur", "hrv": "hr",
    "bul": "bg", "lit": "lt", "lat": "la", "mri": "mi", "mao": "mi", "mal": "ml", "cym": "cy", "wel": "cy",
    "slk": "sk", "slo": "sk", "tel": "te", "fas": "fa", "per": "fa", "pes": "fa", "lav": "lv", "lvs": "lv",
    "ben": "bn", "srp": "sr", "aze": "az", "slv": "sl", "kan": "kn", "est": "et", "ekk": "et", "mkd": "mk",
    "mac": "mk", "bre": "br", "eus": "eu", "baq": "eu", "isl": "is", "ice": "is", "hye": "hy", "arm": "hy",
    "nep": "ne", "npi": "ne", "mon": "mn", "khk": "mn", "bos": "bs", "kaz": "kk", "sqi": "sq", "alb": "sq",
    "swa": "sw", "swh": "sw", "glg": "gl", "mar": "mr", "pan": "pa", "sin": "si", "khm": "km", "sna": "sn",
    "yor": "yo", "som": "so", "afr": "af", "oci": "oc", "kat": "ka", "geo": "ka", "bel": "be", "tgk": "tg",
    "snd": "sd", "guj": "gu", "amh": "am", "yid": "yi", "ji": "yi", "lao": "lo", "uzb": "uz", "uzn": "uz",
    "fao": "fo", "hat": "ht", "pus": "ps", "pbt": "ps", "tuk": "tk", "nno": "nn", "mlt": "mt", "san": "sa",
    "ltz": "lb", "mya": "my", "bur": "my", "bod": "bo", "tib": "bo", "tgl": "tl", "fil": "tl", "mlg": "mg",
    "plt": "mg", "asm": "as", "tat": "tt", "lin": "ln", "hau": "ha", "bak": "ba", "jav": "jw", "jv": "jw",
    "sun": "su",
}


def normalize_language(value: str | None) -> str | None:
    """A Whisper language code from what a user may type: "en", "EN-us", "eng", "nb-NO", "English", "auto"."""
    from mlx_whisper.tokenizer import LANGUAGES, TO_LANGUAGE_CODE

    if value is None:
        return None
    v = value.strip().lower().replace("_", "-")
    if v in ("", "auto", "detect", "und"):
        return None
    base = v.split("-")[0]
    for candidate in (v, base):
        if candidate in LANGUAGES:
            return candidate
        if candidate in _LANGUAGE_ALIASES:
            return _LANGUAGE_ALIASES[candidate]
        if candidate in TO_LANGUAGE_CODE:
            return TO_LANGUAGE_CODE[candidate]
    raise ValueError(f"unknown language {value!r}: use a code such as en, de, fr, es (or leave it empty to detect)")


# --------------------------------------------------------------------------- audio source


def choose_source(vocals: Audio, mix: Audio | None, opts: LyricsOptions) -> tuple[np.ndarray, str]:
    """The audio Whisper transcribes, and a label for it."""
    source = opts.source
    if source == "auto":
        source = "blend" if mix is not None else "vocals"
    if source in ("mix", "blend") and mix is None:
        raise ValueError(f"--source {source} needs --mix")
    if source == "vocals":
        return vocals.samples, "vocals stem"
    assert mix is not None
    n = len(vocals.samples)
    m = mix.samples[:n]
    if len(m) < n:
        m = np.pad(m, (0, n - len(m)))
    if source == "mix":
        return m.astype(np.float32), "mix"
    gain = float(10.0 ** (-opts.blend_db / 20.0))
    accompaniment = m - vocals.samples
    return (vocals.samples + gain * accompaniment).astype(np.float32), f"vocals + accompaniment at -{opts.blend_db:g} dB"


# --------------------------------------------------------------------------- Whisper


def _device(opts: LyricsOptions) -> str:
    import mlx.core as mx

    want = opts.device
    metal = bool(mx.metal.is_available())
    if want == "mps" and not metal:
        raise RuntimeError("--device mps was requested but Metal (the Apple GPU) is not available")
    use_gpu = metal and want != "cpu"
    mx.set_default_device(mx.gpu if use_gpu else mx.cpu)
    return "mps" if use_gpu else "cpu"


def _load_model(path: Path, fp16: bool):
    import mlx.core as mx
    from mlx_whisper.transcribe import ModelHolder

    return ModelHolder.get_model(str(path), mx.float16 if fp16 else mx.float32)


def detect_language(model, samples: np.ndarray, spans: list[tuple[float, float]], fp16: bool) -> tuple[str, dict]:
    """Language of the first ~30 s of singing."""
    import mlx.core as mx
    from mlx_whisper.audio import N_FRAMES, N_SAMPLES, log_mel_spectrogram, pad_or_trim

    pieces, total = [], 0
    limit = int(LANG_DETECT_S * SAMPLE_RATE)
    for s, e in spans:
        piece = samples[int(s * SAMPLE_RATE):int(e * SAMPLE_RATE)]
        pieces.append(piece)
        total += len(piece)
        if total >= limit:
            break
    clip = np.concatenate(pieces)[:limit] if pieces else samples[:limit]
    mel = log_mel_spectrogram(clip, n_mels=model.dims.n_mels, padding=N_SAMPLES)
    mel = pad_or_trim(mel, N_FRAMES, axis=-2).astype(mx.float16 if fp16 else mx.float32)
    _, probs = model.detect_language(mel)
    best = max(probs, key=probs.get)
    return best, probs


class _ProgressBar:
    """What ``tqdm.tqdm(total=...)`` gives mlx-whisper's transcribe loop: forwards progress."""

    def __init__(self, total: float | None, callback: Callable[[float], None]) -> None:
        self.total = float(total) if total and total > 0 else 0.0
        self.n = 0.0
        self._callback = callback

    def __enter__(self) -> _ProgressBar:
        return self

    def __exit__(self, *exc: object) -> bool:
        return False

    def update(self, n: float = 1) -> None:
        self.n += n
        if self.total > 0:
            try:
                self._callback(min(1.0, max(0.0, self.n / self.total)))
            except Exception:  # noqa: BLE001 - progress must never break the transcription
                pass


class _TqdmShim:
    """Stands in for the ``tqdm`` module inside ``mlx_whisper.transcribe``.

    With ``verbose=None`` mlx-whisper reports no progress, and a song sung through without a
    pause is one chunk of several Whisper windows (about 30 s of work).  Its loop calls
    ``tqdm.tqdm(total=<mel frames>, ...)`` and ``pbar.update(<frames done>)`` once per window;
    this forwards that share to the stage's progress.
    """

    def __init__(self, callback: Callable[[float], None]) -> None:
        self._callback = callback

    def tqdm(self, *args: object, total: float | None = None, **kwargs: object) -> _ProgressBar:  # noqa: ARG002
        return _ProgressBar(total, self._callback)


@contextmanager
def _window_progress(callback: Callable[[float], None] | None):
    """Route mlx-whisper's per-window progress to ``callback`` for the duration of a call."""
    module = sys.modules.get("mlx_whisper.transcribe")
    if callback is None or module is None or not hasattr(getattr(module, "tqdm", None), "tqdm"):
        yield
        return
    saved = module.tqdm
    module.tqdm = _TqdmShim(callback)
    try:
        yield
    finally:
        module.tqdm = saved


def _transcribe_chunk(audio: np.ndarray, model_path: Path, language: str, fp16: bool, opts: LyricsOptions,
                      on_progress: Callable[[float], None] | None = None) -> dict:
    import mlx_whisper

    with _window_progress(on_progress):
        return mlx_whisper.transcribe(
            audio,
            path_or_hf_repo=str(model_path),
            verbose=None,
            language=language,
            task="transcribe",
            temperature=opts.temperatures,
            compression_ratio_threshold=opts.compression_ratio_threshold,
            logprob_threshold=opts.logprob_threshold,
            no_speech_threshold=opts.no_speech_threshold,
            condition_on_previous_text=False,
            word_timestamps=True,
            hallucination_silence_threshold=opts.hallucination_silence_threshold,
            fp16=fp16,
        )


def to_segments(result: dict, chunk: vad.Chunk) -> list[textfilter.Segment]:
    """Whisper's segments for one chunk, in song time, clamped to the chunk."""
    out: list[textfilter.Segment] = []
    lo, hi = chunk.start, chunk.end
    for seg in result.get("segments") or []:
        words = []
        for w in seg.get("words") or []:
            raw = str(w.get("word", ""))
            text = raw.strip()
            if not text:
                continue
            start = min(hi, max(lo, lo + float(w["start"])))
            end = min(hi, max(start, lo + float(w["end"])))
            prob = float(w.get("probability", 0.0))
            # Whisper starts a word with a space where the language puts one; Chinese,
            # Japanese, Thai... words (characters) come without.
            words.append(textfilter.Word(start=start, end=end, text=text, prob=prob if np.isfinite(prob) else 0.0,
                                         space=raw[:1].isspace()))
        if not words:
            continue
        out.append(textfilter.Segment(
            start=words[0].start, end=words[-1].end, words=words,
            avg_logprob=float(seg.get("avg_logprob", 0.0)), no_speech_prob=float(seg.get("no_speech_prob", 0.0)),
            compression_ratio=float(seg.get("compression_ratio", 1.0)), temperature=float(seg.get("temperature", 0.0)),
        ))
    return out


# --------------------------------------------------------------------------- document


def word_confidence(w: textfilter.Word) -> float:
    """Whisper's word probability, lowered for words with little vocal energy under them."""
    support = min(1.0, max(0.0, w.support))
    return round(float(np.clip(w.prob * (0.5 + 0.5 * support), 0.0, 1.0)), 3)


def build_document(segments: list[textfilter.Segment], language: str, device: str, elapsed_s: float) -> dict:
    out = []
    for seg in segments:
        words = [{"start": round(w.start, 3), "end": round(max(w.end, w.start), 3), "text": w.text,
                  "confidence": word_confidence(w)} for w in seg.words]
        if not words:
            continue
        out.append({"start": words[0]["start"], "end": max(words[-1]["end"], words[0]["start"]),
                    "text": textfilter.join_words(seg.words), "words": words})
    return {"tool": tool_info(models.WHISPER_REPO, device, elapsed_s), "language": language, "segments": out}


# --------------------------------------------------------------------------- command


def run(input_path: Path, mix_path: Path | None, out_dir: Path, proto: Protocol, opts: LyricsOptions,
        models_dir: Path) -> list[str]:
    started = time.monotonic()
    proto.progress(0.01, "Reading audio", force=True)
    vocals = load_mono(input_path, SAMPLE_RATE)
    mix = load_mono(mix_path, SAMPLE_RATE) if mix_path else None
    duration = vocals.duration_s
    if mix is not None and abs(mix.duration_s - duration) > 0.05:
        proto.log(f"the mix ({mix.duration_s:.2f} s) and the vocals stem ({duration:.2f} s) differ in length; "
                  "using the stem's timeline", level="warning")

    act = vad.detect(vocals.samples, SAMPLE_RATE)
    spans = vad.regions(act, duration)
    sung = sum(e - s for s, e in spans)
    if act.singing_db is not None:
        proto.log(f"vocal activity: {len(spans)} regions, {sung:.1f} s of {duration:.1f} s "
                  f"(singing level {act.singing_db:.1f} dBFS, threshold {act.threshold_db:.1f} dBFS)")
    device = _device(opts)
    if not spans:
        proto.log("no singing in the vocals stem (silent, or only quiet bleed from other instruments): "
                  "no lyrics", level="warning")
        doc = build_document([], normalize_language(opts.language) or "und", device, time.monotonic() - started)
        return [str(write_json(out_dir / RESULT_FILE, doc))]

    source, label = choose_source(vocals, mix, opts)
    proto.log(f"transcribing the {label}")

    proto.progress(0.03, "Loading Whisper large-v3-turbo", force=True)
    model_path = models.ensure_whisper(models_dir, lambda p, m: proto.progress(0.03 + 0.07 * p, m), opts.allow_download)
    fp16 = device != "cpu"
    t = time.monotonic()
    model = _load_model(model_path, fp16)
    proto.log(f"Whisper large-v3-turbo loaded on {device} in {time.monotonic() - t:.1f} s")

    language = normalize_language(opts.language)
    if language is None:
        proto.progress(0.1, "Detecting the language", force=True)
        language, probs = detect_language(model, source, spans, fp16)
        top = sorted(probs.items(), key=lambda kv: -kv[1])[:3]
        proto.log("language: " + ", ".join(f"{k} {v:.2f}" for k, v in top))

    chunks = vad.pack(spans, opts.chunk_s)
    raw: list[textfilter.Segment] = []
    total = sum(c.end - c.start for c in chunks)
    done = 0.0
    t = time.monotonic()
    for i, chunk in enumerate(chunks):
        label = f"Transcribing lyrics ({i + 1}/{len(chunks)})"
        proto.progress(0.12 + 0.83 * done / total, label, force=True)
        audio = vad.render_chunk(source, SAMPLE_RATE, chunk)

        def on_window(share: float, done: float = done, length: float = chunk.end - chunk.start,
                      label: str = label) -> None:
            proto.progress(0.12 + 0.83 * (done + share * length) / total, label)

        result = _transcribe_chunk(audio, model_path, language, fp16, opts, on_window)
        segs = to_segments(result, chunk)
        for s in segs:
            eprint(f"[whisper {s.start:7.2f}-{s.end:7.2f} lp={s.avg_logprob:5.2f} ns={s.no_speech_prob:.2f} "
                   f"cr={s.compression_ratio:.2f} T={s.temperature:.1f}] {s.text}")
        raw.extend(segs)
        done += chunk.end - chunk.start
    asr_s = time.monotonic() - t

    removed: list[str] = []
    cleaned = textfilter.clean_segments(raw, support=act.coverage, log=removed.append)
    for msg in removed:
        eprint(f"[filter] {msg}")
    n_raw = sum(len(s.words) for s in raw)
    n_words = sum(len(s.words) for s in cleaned)
    proto.log(f"{len(cleaned)} lines, {n_words} words from {n_raw} raw words (annotations, hallucinations "
              f"and loops removed, hyphenated words joined) in {asr_s:.1f} s of transcription")

    doc = build_document(cleaned, language, device, time.monotonic() - started)
    path = write_json(out_dir / RESULT_FILE, doc)
    proto.progress(1.0, f"Lyrics: {n_words} words", force=True)
    return [str(path)]
