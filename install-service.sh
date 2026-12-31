#!/usr/bin/env bash

# Register AirBridge LaunchAgent background service (and optional Finder Quick Action)
set -e

SERVICE_ARGS=()
for arg in "$@"; do
    case "$arg" in
        --no-context-menu)
            SERVICE_ARGS+=("--no-context-menu")
            ;;
        -h|--help)
            echo "Usage: ./install-service.sh [--no-context-menu]"
            echo ""
            echo "Options:"
            echo "  --no-context-menu  Skip installing the Finder 'Send with AirBridge' Quick Action"
            exit 0
            ;;
        *)
            echo "[WARN] Unknown option: $arg"
            ;;
    esac
done

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
NODE_BIN=$(command -v node || echo "/opt/homebrew/bin/node")

if [ ! -x "$NODE_BIN" ]; then
    echo "[ERROR] Node.js is required to install the AirBridge background service."
    echo "Please install Node.js from https://nodejs.org"
    exit 1
fi

"$NODE_BIN" "$DIR/bin/airbridge.js" service install "${SERVICE_ARGS[@]}"

if [ "$(uname -s)" = "Darwin" ] && [ -x "$DIR/scripts/build-mac-app-applet.sh" ] && command -v osacompile >/dev/null 2>&1; then
    "$DIR/scripts/build-mac-app-applet.sh" "$DIR/AirBridge.app" || true
fi

ACTIVE_PORT="${PORT:-}"
if [ -z "$ACTIVE_PORT" ]; then
    ACTIVE_PORT=$("$NODE_BIN" "$DIR/bin/airbridge.js" service port 2>/dev/null || echo "5050")
fi
ACTIVE_PORT=${ACTIVE_PORT:-5050}

echo "  Opening http://localhost:${ACTIVE_PORT} in your browser..."
open "http://localhost:${ACTIVE_PORT}" 2>/dev/null || true
