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

# Resolve persisted port and runtime token PIDs before terminating processes
TARGET_PORT="${PORT:-}"
RUNTIME_PIDS=""
if [ -x "$NODE_BIN" ]; then
    if [ -z "$TARGET_PORT" ]; then
        TARGET_PORT=$("$NODE_BIN" -e '
            const fs = require("fs");
            const path = require("path");
            const root = process.argv[1];
            const { getAppDataDir } = require(path.join(root, "server/lib/stateStore"));
            const { resolveStartupNetworkConfig } = require(path.join(root, "server/lib/networkSettings"));
            const dir = getAppDataDir(process.env);
            let persisted;
            try {
                const raw = JSON.parse(fs.readFileSync(path.join(dir, ".airbridge_state.json"), "utf8"));
                persisted = raw && raw.networkSettings;
            } catch {}
            console.log(resolveStartupNetworkConfig(process.env, persisted).httpPort);
        ' "$DIR" 2>/dev/null || echo "5050")
    fi
    RUNTIME_PIDS=$("$NODE_BIN" -e '
        const fs = require("fs");
        const path = require("path");
        const root = process.argv[1];
        const { getAppDataDir } = require(path.join(root, "server/lib/stateStore"));
        const dir = getAppDataDir(process.env);
        try {
            for (const name of fs.readdirSync(dir)) {
                if (!/^host-token-\d+\.json$/.test(name)) continue;
                try {
                    const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
                    if (parsed && Number.isInteger(parsed.pid) && parsed.pid > 1) {
                        console.log(parsed.pid);
                    }
                } catch {}
            }
        } catch {}
    ' "$DIR" 2>/dev/null || true)
fi
TARGET_PORT=${TARGET_PORT:-5050}

# Terminate any remaining server process from runtime metadata or active port
if [ -n "$RUNTIME_PIDS" ]; then
    while IFS= read -r pid; do
        if [ -n "$pid" ]; then
            kill "$pid" 2>/dev/null || true
        fi
    done <<< "$RUNTIME_PIDS"
fi

PIDS=$(lsof -ti ":${TARGET_PORT}" 2>/dev/null || true)
if [ -n "$PIDS" ]; then
    while IFS= read -r pid; do
        if [ -n "$pid" ]; then
            kill -9 "$pid" 2>/dev/null || true
        fi
    done <<< "$PIDS"
fi

echo "[Status] AirBridge background service stopped and uninstalled."

