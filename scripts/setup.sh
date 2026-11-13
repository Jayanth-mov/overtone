#!/usr/bin/env bash
# One-time (and repeatable) setup of Overtone on this Mac.
#
#   scripts/setup.sh [--check] [--tools a,b] [--quality best|fast|all] [--no-sync]
#
# 1. syncs the backend environment (backend/.venv)
# 2. installs the frontend dependencies if they are missing
# 3. for every tool project under backend/tools/: syncs its uv environment and runs its
#    `setup` command (model downloads into models/, through scripts/mlrun)
# 4. reports what is missing.  --check only reports and changes nothing.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=env.sh
. "$ROOT/scripts/env.sh"

CHECK=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  esac
done

say() { printf '\033[1;34m[setup]\033[0m %s\n' "$*"; }

if ! command -v uv >/dev/null; then
  echo "setup.sh: uv not found in $OVERTONE_ROOT/.tools/bin; see docs/spec.md §2.2" >&2
  exit 1
fi

# `uv sync` with this exFAT volume's workarounds (the tool environments get the same treatment in
# overtone.toolsetup): AppleDouble ("._*") files inside the environment make uninstalls fail with
# "Directory not empty", so they are deleted first; and macOS writing them while uv installs a wheel
# can fail its RECORD check, so such a failure is retried once.
sync_project() {
  local project="$1" log attempt
  log="$ROOT/.cache/setup/$(basename "$project")-sync.log"
  mkdir -p "$ROOT/.cache/setup"
  for attempt in 1 2; do
    "$ROOT/scripts/clean-appledouble.sh" --quiet "$project/.venv"
    if uv sync --project "$project" 2>&1 | tee "$log"; then
      return 0
    fi
    if [ "$attempt" = 1 ] && grep -qE "RECORD file doesn't match wheel contents|Directory not empty" "$log"; then
      say "uv sync tripped over macOS AppleDouble files; cleaning up and trying once more"
      continue
    fi
    return 1
  done
}

if [ "$CHECK" = 0 ]; then
  say "Backend environment"
  sync_project "$ROOT/backend"
  if [ ! -d "$ROOT/frontend/node_modules" ] && command -v npm >/dev/null; then
    say "Frontend dependencies"
    (cd "$ROOT/frontend" && npm ci)
  fi
elif [ ! -d "$ROOT/backend/.venv" ]; then
  echo "backend environment: not set up (run scripts/setup.sh without --check)"
  exit 1
fi

say "ML tools"
exec uv run --project "$ROOT/backend" python -m overtone.toolsetup "$@"
