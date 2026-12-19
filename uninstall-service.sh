#!/usr/bin/env bash

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
NODE_BIN=$(command -v node || echo "/opt/homebrew/bin/node")

# Unregister and stop AirBridge LaunchAgent background service
launchctl bootout "gui/$(id -u)/com.airbridge.server" 2>/dev/null || true
launchctl unload ~/Library/LaunchAgents/com.airbridge.server.plist 2>/dev/null || true
rm -f ~/Library/LaunchAgents/com.airbridge.server.plist

# Remove Finder Quick Action / Services registration
if [ -x "$NODE_BIN" ] && [ -f "$DIR/bin/airbridge.js" ]; then
    "$NODE_BIN" "$DIR/bin/airbridge.js" uninstall-context-menu >/dev/null 2>&1 || true
fi
rm -rf "$HOME/Library/Services/Send with AirBridge.workflow"

# Terminate any remaining server process on port 5050
PIDS=$(lsof -ti :5050 2>/dev/null || true)
if [ -n "$PIDS" ]; then
    while IFS= read -r pid; do
        if [ -n "$pid" ]; then
            kill -9 "$pid" 2>/dev/null || true
        fi
    done <<< "$PIDS"
fi

echo "[Status] AirBridge background service stopped and uninstalled."

