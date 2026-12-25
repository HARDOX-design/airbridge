#!/usr/bin/env bash

# Unregister and stop AirBridge LaunchAgent background service
SERVICE_ARGS=()
UNINSTALL_CONTEXT_MENU=1
for arg in "$@"; do
    case "$arg" in
        --no-context-menu)
            SERVICE_ARGS+=("--no-context-menu")
            UNINSTALL_CONTEXT_MENU=0
            ;;
        -h|--help)
            echo "Usage: ./uninstall-service.sh [--no-context-menu]"
            echo ""
            echo "Options:"
            echo "  --no-context-menu  Keep the Finder 'Send with AirBridge' Quick Action"
            exit 0
            ;;
        *)
            echo "[WARN] Unknown option: $arg"
            ;;
    esac
done

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
NODE_BIN=$(command -v node || echo "/opt/homebrew/bin/node")

if [ -x "$NODE_BIN" ] && [ -f "$DIR/bin/airbridge.js" ]; then
    exec "$NODE_BIN" "$DIR/bin/airbridge.js" service uninstall "${SERVICE_ARGS[@]}"
fi

# Minimal fallback when Node.js is unavailable
launchctl bootout "gui/$(id -u)/com.airbridge.server" 2>/dev/null || true
launchctl unload "$HOME/Library/LaunchAgents/com.airbridge.server.plist" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/com.airbridge.server.plist"
if [ "$UNINSTALL_CONTEXT_MENU" -eq 1 ]; then
    rm -rf "$HOME/Library/Services/Send with AirBridge.workflow"
fi

TARGET_PORT="${PORT:-5050}"
PIDS=$(lsof -ti ":${TARGET_PORT}" 2>/dev/null || true)
if [ -n "$PIDS" ]; then
    while IFS= read -r pid; do
        if [ -n "$pid" ]; then
            kill -9 "$pid" 2>/dev/null || true
        fi
    done <<< "$PIDS"
fi

echo "[Status] AirBridge background service stopped and uninstalled."
