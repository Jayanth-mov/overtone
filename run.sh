#!/usr/bin/env bash
# Run Overtone: backend on http://127.0.0.1:8765 serving the built web app, opened in Chrome.
#
#   ./run.sh [--no-open] [--no-build] [--port N] [--host H] [--data-dir DIR]
#
# Steps: source scripts/env.sh (keeps caches and models on this SSD), make sure the backend
# environment is synced, rebuild the frontend when frontend/dist is missing or older than its
# sources, start the server, and open Chrome once it answers.  Ctrl-C stops the server.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/env.sh
. "$ROOT/scripts/env.sh"

HOST="127.0.0.1"
PORT="8765"
OPEN=1
BUILD=1
EXTRA=()
while [ $# -gt 0 ]; do
  case "$1" in
    --no-open) OPEN=0 ;;
    --no-build) BUILD=0 ;;
    --port) PORT="${2:?--port needs a value}"; shift ;;
    --port=*) PORT="${1#*=}" ;;
    --host) HOST="${2:?--host needs a value}"; shift ;;
    --host=*) HOST="${1#*=}" ;;
    --data-dir) EXTRA+=(--data-dir "${2:?--data-dir needs a value}"); shift ;;
    --data-dir=*) EXTRA+=(--data-dir "${1#*=}") ;;
    -h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "run.sh: unknown option $1 (try --help)" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '\033[1;34m[overtone]\033[0m %s\n' "$*"; }

command -v uv >/dev/null || { echo "run.sh: uv not found in $OVERTONE_ROOT/.tools/bin" >&2; exit 1; }

say "Syncing the backend environment"
uv sync --project "$ROOT/backend" --quiet

# Frontend: build when dist is missing or any source is newer than the last build.
FRONT="$ROOT/frontend"
if [ "$BUILD" = 1 ] && [ -f "$FRONT/package.json" ]; then
  stale=""
  if [ ! -f "$FRONT/dist/index.html" ]; then
    stale="no build yet"
  else
    # Only paths that exist (find fails on a missing one), and `-print -quit` instead of
    # `| head -n 1`: under `set -o pipefail` head closing the pipe early makes find die of
    # SIGPIPE once enough files are newer, and that would end this script without a word.
    sources=()
    for p in src public index.html vite.config.ts package.json package-lock.json tsconfig.json; do
      [ -e "$FRONT/$p" ] && sources+=("$FRONT/$p")
    done
    newer="$(find "${sources[@]}" -type f ! -name '._*' -newer "$FRONT/dist/index.html" -print -quit 2>/dev/null || true)"
    [ -n "$newer" ] && stale="sources changed (${newer#"$FRONT"/})"
  fi
  if [ -n "$stale" ]; then
    say "Building the web app: $stale"
    if [ ! -d "$FRONT/node_modules" ]; then
      say "Installing frontend dependencies (first run)"
      (cd "$FRONT" && npm ci)
    fi
    (cd "$FRONT" && npm run build)
  fi
fi

URL="http://$HOST:$PORT"
if [ "$OPEN" = 1 ]; then
  # Open Chrome once the server answers (in the background; gives up after 60 s).
  (
    for _ in $(seq 1 120); do
      if curl -fs "$URL/api/health" >/dev/null 2>&1; then
        open -a "Google Chrome" "$URL" 2>/dev/null || open "$URL"
        exit 0
      fi
      sleep 0.5
    done
  ) &
fi

say "Starting Overtone at $URL (Ctrl-C to stop)"
exec uv run --project "$ROOT/backend" python -m overtone --host "$HOST" --port "$PORT" ${EXTRA[@]+"${EXTRA[@]}"}
