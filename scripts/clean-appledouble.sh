#!/usr/bin/env bash
# Delete macOS AppleDouble files ("._name") under the given folders and say how many went.
#
#   scripts/clean-appledouble.sh [-n|--dry-run] [-q|--quiet] [DIR ...]
#
# Default folders: every backend/tools/*/.venv, backend/.venv, frontend/node_modules and .git
# (git reads "._pack-*.idx" in .git/objects/pack as a broken pack index).
# On this exFAT volume macOS keeps each file's extended attributes in a "._name" companion that
# takes a full 1 MB cluster (one tool environment had 23,498 of them: 23 GB).  Inside environments
# and node_modules they are pure waste, and they make `uv sync` fail ("Directory not empty").
# Do not run it on an environment while something is installing into or running from it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DRY=0
QUIET=0
DIRS=()
while [ $# -gt 0 ]; do
  case "$1" in
    -n|--dry-run) DRY=1 ;;
    -q|--quiet) QUIET=1 ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --) shift; DIRS+=("$@"); break ;;
    -*) echo "clean-appledouble.sh: unknown option $1 (try --help)" >&2; exit 2 ;;
    *) DIRS+=("$1") ;;
  esac
  shift
done
if [ ${#DIRS[@]} -eq 0 ]; then
  for d in "$ROOT"/backend/tools/*/.venv "$ROOT/backend/.venv" "$ROOT/frontend/node_modules" "$ROOT/.git"; do
    DIRS+=("$d")
  done
fi

total=0
for d in "${DIRS[@]}"; do
  [ -d "$d" ] || continue
  # `|| true`: a companion vanishing mid-walk (deleted with its main file) makes find complain.
  if [ "$DRY" = 1 ]; then
    n="$( { find "$d" -type f -name '._*' -print 2>/dev/null || true; } | wc -l | tr -d ' ')"
  else
    n="$( { find "$d" -type f -name '._*' -print -delete 2>/dev/null || true; } | wc -l | tr -d ' ')"
  fi
  total=$((total + n))
  if [ "$QUIET" = 0 ] && [ "$n" -gt 0 ]; then
    printf '%8d  %s\n' "$n" "${d#"$ROOT"/}"
  fi
done

if [ "$QUIET" = 0 ]; then
  if [ "$DRY" = 1 ]; then
    echo "Found $total AppleDouble (._*) files (about $total MB on this volume); nothing deleted."
  else
    echo "Removed $total AppleDouble (._*) files (about $total MB on this volume)."
  fi
fi
