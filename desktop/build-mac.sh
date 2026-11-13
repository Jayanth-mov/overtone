#!/usr/bin/env bash
# Build Overtone.app for this Mac and install it in /Applications.
#
#   desktop/build-mac.sh [--no-install] [--skip-frontend]
#
# The app is a thin native shell: the engine, models and song library stay in the
# project folder on the SSD (see main.js), so the app needs that drive connected.
# It is signed ad hoc (runs on this Mac; not for distribution — see docs/spec.md).
# The Electron download is cached in .cache/electron on the SSD; the app is built
# in ~/Library/Caches/Overtone-build (internal disk, ~250 MB) and moved into place.
set -euo pipefail

DESKTOP="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DESKTOP/.." && pwd)"
# shellcheck source=../scripts/env.sh
. "$ROOT/scripts/env.sh"

INSTALL=1
FRONTEND=1
for arg in "$@"; do
  case "$arg" in
    --no-install) INSTALL=0 ;;
    --skip-frontend) FRONTEND=0 ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "build-mac.sh: unknown option $arg" >&2; exit 2 ;;
  esac
done

say() { printf '\033[1;34m[desktop]\033[0m %s\n' "$*"; }

export electron_config_cache="$ROOT/.cache/electron"
export ELECTRON_SKIP_BINARY_DOWNLOAD=1 # packager fetches its own copy (same cache)
STAGE="$HOME/Library/Caches/Overtone-build"
APP_NAME="Overtone"
TARGET="/Applications/$APP_NAME.app"

cd "$DESKTOP"
if [ ! -d node_modules/@electron/packager ] || [ package.json -nt node_modules/.package-lock.json ]; then
  say "Installing build tools (Electron packager)"
  npm install --no-audit --no-fund
fi

if [ "$FRONTEND" = 1 ]; then
  say "Building the web app"
  (cd "$ROOT/frontend" && npm run build >/dev/null)
fi

ELECTRON_VERSION="$(node -p "require('./package.json').devDependencies.electron")"
APP_VERSION="$(node -p "require('./package.json').version")"
say "Packaging $APP_NAME $APP_VERSION (Electron $ELECTRON_VERSION, arm64)"
rm -rf "$STAGE"
mkdir -p "$STAGE"
npx --no-install electron-packager . "$APP_NAME" \
  --platform=darwin --arch=arm64 \
  --electron-version="$ELECTRON_VERSION" \
  --app-version="$APP_VERSION" \
  --app-bundle-id=dev.overtone.desktop \
  --app-category-type=public.app-category.music \
  --icon="$DESKTOP/build/icon.icns" \
  --extend-info="$DESKTOP/build/Info.extra.plist" \
  --darwin-dark-mode-support \
  --asar \
  --prune=true \
  --ignore='(^|/)\._' --ignore='^/build($|/)' --ignore='^/build-mac\.sh$' --ignore='^/README\.md$' \
  --out="$STAGE" --overwrite --quiet

BUILT="$STAGE/$APP_NAME-darwin-arm64/$APP_NAME.app"
[ -d "$BUILT" ] || { echo "build-mac.sh: packager produced no app at $BUILT" >&2; exit 1; }

say "Signing for this Mac (ad hoc)"
find "$BUILT" -name '._*' -delete
xattr -cr "$BUILT"
codesign --force --deep --sign - "$BUILT"
codesign --verify --deep --strict "$BUILT"

if [ "$INSTALL" = 0 ]; then
  say "Built $BUILT"
  exit 0
fi

if pgrep -f "$TARGET/Contents/MacOS/" >/dev/null 2>&1; then
  say "Quitting the running $APP_NAME"
  osascript -e "tell application \"$APP_NAME\" to quit" >/dev/null 2>&1 || true
  for _ in $(seq 1 40); do pgrep -f "$TARGET/Contents/MacOS/" >/dev/null 2>&1 || break; sleep 0.25; done
fi
say "Installing $TARGET"
rm -rf "$TARGET"
mv "$BUILT" "$TARGET"
rm -rf "$STAGE"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$TARGET" >/dev/null 2>&1 || true
say "Done: open it from Applications, Launchpad or Spotlight (\"Overtone\")"
