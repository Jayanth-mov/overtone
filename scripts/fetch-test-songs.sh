#!/usr/bin/env bash
# Download Overtone's Creative Commons test songs into data/test-songs/.
#
# Reads fixtures/real_songs.json, downloads every song and its reference lyrics,
# verifies each download against the sha256 recorded there, and derives:
#   <slug>.mp3            the recording
#   <slug>.lyrics.txt     reference lyrics
#   <slug>.timings.json   {"lines": [...], "words": [...]} in seconds (Jamendo songs only)
#   excerpt_30s.wav       30 s of one vocal song (16-bit, 44.1 kHz, stereo)
#   excerpt_30s.json      the lyric lines/words inside the excerpt, in excerpt time
#
# Idempotent: files that are already present and verified are left alone.
#
#   scripts/fetch-test-songs.sh           fetch whatever is missing or corrupt
#   scripts/fetch-test-songs.sh --force   download and rebuild everything
#   scripts/fetch-test-songs.sh --check   verify only; exit 1 if anything is missing or wrong
#
# Needs curl, shasum (both ship with macOS), ffmpeg (brew install ffmpeg) and the
# backend uv environment (for JSON handling).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=env.sh
. "$ROOT/scripts/env.sh"

MANIFEST="$ROOT/fixtures/real_songs.json"
DEST="$ROOT/data/test-songs"
RAW="$ROOT/.cache/test-songs"   # raw lyric/timing downloads, re-fetchable
FORCE=0
CHECK=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --check) CHECK=1 ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

log() { printf '%s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 not found: $2"; }
need curl "it ships with macOS"
need shasum "it ships with macOS"
need ffmpeg "install it with: brew install ffmpeg"
need uv "source scripts/env.sh (uv lives in .tools/bin)"
[ -f "$MANIFEST" ] || die "manifest missing: $MANIFEST"

py() { uv run --project "$ROOT/backend" python -I - "$@"; }
sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
rel() { printf '%s' "${1#"$ROOT"/}"; }

mkdir -p "$DEST" "$RAW"
PROBLEMS=0

# fetch URL DEST SHA256: download unless DEST already exists with the right hash.
fetch() {
  local url=$1 dest=$2 want=$3 got
  if [ "$FORCE" -eq 0 ] && [ -f "$dest" ] && [ "$(sha256 "$dest")" = "$want" ]; then
    log "ok        $(rel "$dest")"
    return 0
  fi
  if [ "$CHECK" -eq 1 ]; then
    if [ -f "$dest" ]; then log "BAD HASH  $(rel "$dest")"; else log "MISSING   $(rel "$dest")"; fi
    PROBLEMS=1
    return 0
  fi
  log "download  $(rel "$dest")"
  if ! curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 30 -o "$dest.part" "$url"; then
    rm -f "$dest.part"
    die "download failed: $url"
  fi
  got=$(sha256 "$dest.part")
  if [ "$got" != "$want" ]; then
    rm -f "$dest.part"
    die "sha256 mismatch for $url: got $got, expected $want"
  fi
  mv -f "$dest.part" "$dest"
}

# 1. Everything with a fixed sha256: recordings, pinned lyrics and timing files.
PLAN=$(py "$MANIFEST" "$DEST" "$RAW" <<'PY'
import json, sys
manifest, dest, raw = sys.argv[1:4]
m = json.load(open(manifest, encoding="utf-8"))
for s in m["songs"]:
    print(s["download_url"], f"{dest}/{s['file']}", s["sha256"], sep="\t")
    if s["lyrics_url"].startswith("https://huggingface.co/"):  # pinned revision: byte-stable
        print(s["lyrics_url"], f"{dest}/{s['lyrics_file']}", s["lyrics_sha256"], sep="\t")
    t = s.get("timings")
    if t:
        for key, suffix in (("lines", "lines.json"), ("words", "words.csv"), ("words_text", "words.txt")):
            print(t[f"{key}_url"], f"{raw}/{s['slug']}.{suffix}", t[f"{key}_sha256"], sep="\t")
PY
)
while IFS=$'\t' read -r url dest want; do
  [ -n "$url" ] && fetch "$url" "$dest" "$want"
done <<< "$PLAN"

# 2. Lyrics published only on a web page (schema.org JSON-LD), fetched when missing.
PAGES=$(py "$MANIFEST" "$DEST" "$RAW" <<'PY'
import json, sys
manifest, dest, raw = sys.argv[1:4]
for s in json.load(open(manifest, encoding="utf-8"))["songs"]:
    if not s["lyrics_url"].startswith("https://huggingface.co/"):
        print(s["lyrics_url"], f"{raw}/{s['slug']}.page.html", f"{dest}/{s['lyrics_file']}", s["lyrics_sha256"], sep="\t")
PY
)
while IFS=$'\t' read -r url page out want; do
  [ -n "$url" ] || continue
  if [ "$FORCE" -eq 0 ] && [ -s "$out" ]; then
    if [ "$(sha256 "$out")" = "$want" ]; then
      log "ok        $(rel "$out")"
    else
      log "warning   $(rel "$out") differs from the manifest hash (the artist's page may have changed)"
    fi
    continue
  fi
  if [ "$CHECK" -eq 1 ]; then log "MISSING   $(rel "$out")"; PROBLEMS=1; continue; fi
  log "download  $(rel "$out") (from $url)"
  curl -fsSL --retry 3 --connect-timeout 30 -A "Mozilla/5.0 (overtone-fixtures)" -o "$page" "$url" || die "download failed: $url"
  py "$page" "$out" "$want" <<'PY'
import hashlib, json, re, sys
page, out, want = sys.argv[1:4]
html = open(page, encoding="utf-8", errors="replace").read()
text = None
for block in re.findall(r'<script[^>]*type="application/ld\+json"[^>]*>(.*?)</script>', html, re.S):
    data = json.loads(block)
    for item in data if isinstance(data, list) else [data]:
        if item.get("@type") == "MusicRecording":
            text = ((item.get("recordingOf") or {}).get("lyrics") or {}).get("text")
if not text:
    sys.exit(f"no schema.org lyrics found in {page}")
text = "\n".join(line.rstrip() for line in text.replace("\r\n", "\n").split("\n")).strip() + "\n"
open(out, "w", encoding="utf-8").write(text)
if hashlib.sha256(text.encode()).hexdigest() != want:
    print(f"warning: {out} differs from the manifest hash (the artist's page may have changed)", file=sys.stderr)
PY
done <<< "$PAGES"

if [ "$CHECK" -eq 1 ]; then
  # 3. (check mode) the derived timing files must exist.
  DERIVED=$(py "$MANIFEST" "$DEST" <<'PY'
import json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
names = [s["timings"]["file"] for s in m["songs"] if s.get("timings")] + [m["excerpt"]["timings_file"]]
print("\n".join(f"{sys.argv[2]}/{n}" for n in names))
PY
)
  while IFS= read -r f; do
    if [ -s "$f" ]; then log "ok        $(rel "$f")"; else log "MISSING   $(rel "$f")"; PROBLEMS=1; fi
  done <<< "$DERIVED"
else
  # 3. Merge the timing files into <slug>.timings.json.
  py "$MANIFEST" "$DEST" "$RAW" "$FORCE" <<'PY'
import csv, json, os, sys
manifest, dest, raw, force = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1"
for s in json.load(open(manifest, encoding="utf-8"))["songs"]:
    t = s.get("timings")
    if not t:
        continue
    out = os.path.join(dest, t["file"])
    if os.path.exists(out) and not force:
        print(f"ok        data/test-songs/{t['file']}", file=sys.stderr)
        continue
    lines = json.load(open(f"{raw}/{s['slug']}.lines.json", encoding="utf-8"))["lines"]
    words_text = [w.strip() for w in open(f"{raw}/{s['slug']}.words.txt", encoding="utf-8") if w.strip()]
    rows = list(csv.DictReader(open(f"{raw}/{s['slug']}.words.csv", encoding="utf-8")))
    if len(rows) != len(words_text):
        sys.exit(f"{s['slug']}: {len(rows)} word timings but {len(words_text)} words")
    doc = {
        "song": s["slug"],
        "note": "lines: Jam-ALT line alignment of the revised lyrics; words: JamendoLyrics word alignment "
                "(normalised lower-case words of the original lyrics). Seconds from the start of the recording.",
        "lines": [{"start": round(l["start"], 3), "end": round(l["end"], 3), "text": l["text"].strip()} for l in lines],
        "words": [{"start": round(float(r["word_start"]), 3), "end": round(float(r["word_end"]), 3), "text": w}
                  for r, w in zip(rows, words_text)],
    }
    tmp = out + ".part"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(doc, f, indent=1, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, out)
    print(f"built     data/test-songs/{t['file']}", file=sys.stderr)
PY
fi

# 4. The 30-second excerpt.
read -r EX_SONG EX_FILE EX_START EX_DUR EX_JSON <<< "$(py "$MANIFEST" <<'PY'
import json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
e = m["excerpt"]
song = next(s for s in m["songs"] if s["slug"] == e["song"])
print(song["file"], e["file"], e["start_s"], e["duration_s"], e["timings_file"])
PY
)"
EX_OUT="$DEST/$EX_FILE"
EX_SAMPLES=$(py "$EX_DUR" <<'PY'
import sys
print(round(float(sys.argv[1]) * 44100))
PY
)
excerpt_ok() {
  [ -f "$EX_OUT" ] || return 1
  local n
  n=$(ffprobe -v error -select_streams a:0 -show_entries stream=codec_name,sample_rate,channels -of csv=p=0 "$EX_OUT" 2>/dev/null || true)
  [ "$n" = "pcm_s16le,44100,2" ] || return 1
  # data size must be exactly samples * 4 bytes
  [ "$(py "$EX_OUT" <<'PY'
import sys, soundfile as sf
print(sf.info(sys.argv[1]).frames)
PY
)" = "$EX_SAMPLES" ]
}
if [ "$FORCE" -eq 0 ] && excerpt_ok; then
  log "ok        $(rel "$EX_OUT")"
elif [ "$CHECK" -eq 1 ]; then
  log "MISSING   $(rel "$EX_OUT")"; PROBLEMS=1
else
  log "build     $(rel "$EX_OUT") ($EX_DUR s of $EX_SONG from $EX_START s)"
  ffmpeg -nostdin -v error -y -ss "$EX_START" -i "$DEST/$EX_SONG" -map 0:a:0 -vn -map_metadata -1 \
    -af "apad=whole_len=$EX_SAMPLES,atrim=end_sample=$EX_SAMPLES" -ar 44100 -ac 2 -c:a pcm_s16le \
    -fflags +bitexact -flags:a +bitexact "$EX_OUT.part.wav"
  mv -f "$EX_OUT.part.wav" "$EX_OUT"
  excerpt_ok || die "excerpt has the wrong format or length: $EX_OUT"
fi
if [ "$CHECK" -eq 0 ]; then
  py "$MANIFEST" "$DEST" <<'PY'
import json, os, sys
manifest, dest = sys.argv[1:3]
m = json.load(open(manifest, encoding="utf-8"))
e = m["excerpt"]
song = next(s for s in m["songs"] if s["slug"] == e["song"])
start, dur = float(e["start_s"]), float(e["duration_s"])
doc = {"song": song["slug"], "title": song["title"], "artist": song["artist"], "licence": song["licence"],
       "attribution": song["attribution"], "source_file": song["file"], "start_s": start, "duration_s": dur,
       "lines": [], "words": []}
if song.get("timings"):
    t = json.load(open(os.path.join(dest, song["timings"]["file"]), encoding="utf-8"))
    for key in ("lines", "words"):
        doc[key] = [{"start": round(x["start"] - start, 3), "end": round(x["end"] - start, 3), "text": x["text"]}
                    for x in t[key] if x["start"] >= start and x["end"] <= start + dur]
out = os.path.join(dest, e["timings_file"])
with open(out + ".part", "w", encoding="utf-8") as f:
    json.dump(doc, f, indent=1, ensure_ascii=False)
    f.write("\n")
os.replace(out + ".part", out)
print(f"built     data/test-songs/{e['timings_file']} ({len(doc['lines'])} lines, {len(doc['words'])} words)", file=sys.stderr)
PY
fi

if [ "$PROBLEMS" -ne 0 ]; then
  die "test songs incomplete; run scripts/fetch-test-songs.sh"
fi
log "test songs ready in $(rel "$DEST")"
