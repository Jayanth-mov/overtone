#!/usr/bin/env bash
# Development mode: backend with auto-reload + the Vite dev server, together.
#
#   scripts/dev.sh [--port N]       backend port (default 8765); Vite stays on 5173
#
# Open http://127.0.0.1:5173 (Vite proxies /api to the backend).  Ctrl-C stops both.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=env.sh
. "$ROOT/scripts/env.sh"

PORT="8765"
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="${2:?--port needs a value}"; shift ;;
    --port=*) PORT="${1#*=}" ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "dev.sh: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

uv sync --project "$ROOT/backend" --quiet
export OVERTONE_BACKEND="http://127.0.0.1:$PORT"  # read by frontend/vite.config.ts for the /api proxy

# Job control while starting: each background job gets its own process group, so the cleanup
# below can stop whole trees (uvicorn's reloader + worker, npm + vite) and the terminal's Ctrl-C
# reaches only this script.  It is switched off again so the wait loop below stays in our group.
# stdin is /dev/null: a background job reading the terminal would be stopped (SIGTTIN).
set -m
uv run --project "$ROOT/backend" python -m overtone --port "$PORT" --reload </dev/null &
BACKEND=$!
(cd "$ROOT/frontend" && exec npm run dev) </dev/null &
FRONTEND=$!
set +m

cleanup() {
  trap - INT TERM EXIT
  echo
  echo "[overtone] stopping the dev servers"
  kill -TERM -- "-$BACKEND" "-$FRONTEND" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$BACKEND" 2>/dev/null || kill -0 "$FRONTEND" 2>/dev/null || break
    sleep 0.5
  done
  kill -KILL -- "-$BACKEND" "-$FRONTEND" 2>/dev/null || true
}
trap cleanup INT TERM EXIT

echo "[overtone] backend http://127.0.0.1:$PORT  ·  web app http://127.0.0.1:5173  (Ctrl-C stops both)"
# Stop everything when either server exits (bash 3.2 on macOS has no `wait -n`).
while kill -0 "$BACKEND" 2>/dev/null && kill -0 "$FRONTEND" 2>/dev/null; do
  sleep 1
done
