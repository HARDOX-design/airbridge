#!/usr/bin/env bash
set -euo pipefail

# Compiles AirBridge.app/Contents/Resources/AirBridge.applescript into a native
# macOS AppleEvent applet so Dock drops (odoc) and macOS Services are delivered
# to AirBridge.app/Contents/MacOS/AirBridge.

if [ "$(uname -s)" != "Darwin" ]; then
  echo "build-mac-app-applet.sh is only supported on macOS (Darwin)." >&2
  exit 0
fi

if ! command -v osacompile >/dev/null 2>&1; then
  echo "osacompile not found; skipping AirBridge.app applet compilation." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." >/dev/null 2>&1 && pwd)"
APP_BUNDLE="${1:-$REPO_ROOT/AirBridge.app}"
APPLESCRIPT_SRC="$APP_BUNDLE/Contents/Resources/AirBridge.applescript"
INFO_PLIST="$APP_BUNDLE/Contents/Info.plist"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

if [ ! -f "$APPLESCRIPT_SRC" ]; then
  echo "error: missing AppleScript source at $APPLESCRIPT_SRC" >&2
  exit 1
fi

if [ ! -f "$INFO_PLIST" ]; then
  echo "error: missing Info.plist at $INFO_PLIST" >&2
  exit 1
fi

# Preserve the tracked Info.plist (version, document types, NSServices) while
# osacompile writes Contents/MacOS/applet and Resources/Scripts/main.scpt.
TMP_PLIST="$(mktemp)"
trap 'rm -f "$TMP_PLIST"' EXIT
cp "$INFO_PLIST" "$TMP_PLIST"

osacompile -o "$APP_BUNDLE" "$APPLESCRIPT_SRC"

cp "$TMP_PLIST" "$INFO_PLIST"
if [ -x "$APP_BUNDLE/Contents/MacOS/applet" ]; then
  /usr/libexec/PlistBuddy -c "Set :CFBundleExecutable applet" "$INFO_PLIST"
fi

xattr -dr com.apple.quarantine "$APP_BUNDLE" 2>/dev/null || true
codesign --force --deep --sign - "$APP_BUNDLE" 2>/dev/null || true
if [ -x "$LSREGISTER" ]; then
  "$LSREGISTER" -f "$APP_BUNDLE" 2>/dev/null || true
fi
