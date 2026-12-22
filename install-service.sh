#!/usr/bin/env bash

# Register AirBridge LaunchAgent background service (and optional Finder Quick Action)
INSTALL_CONTEXT_MENU=1
for arg in "$@"; do
    case "$arg" in
        --no-context-menu)
            INSTALL_CONTEXT_MENU=0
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
mkdir -p ~/Library/LaunchAgents
LOG_DIR="$HOME/Library/Logs/AirBridge"
mkdir -p "$LOG_DIR"
chmod 700 "$LOG_DIR"

NODE_BIN=$(command -v node || echo "/opt/homebrew/bin/node")

cat <<EOF > ~/Library/LaunchAgents/com.airbridge.server.plist
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.airbridge.server</string>
    <key>ProgramArguments</key>
    <array>
        <string>$NODE_BIN</string>
        <string>server/index.js</string>
    </array>
    <key>WorkingDirectory</key>
    <string>$DIR</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>AUTO_OPEN</key>
        <string>false</string>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>$LOG_DIR/airbridge.log</string>
    <key>StandardErrorPath</key>
    <string>$LOG_DIR/airbridge.log</string>
</dict>
</plist>
EOF

launchctl unload ~/Library/LaunchAgents/com.airbridge.server.plist 2>/dev/null || true
launchctl load ~/Library/LaunchAgents/com.airbridge.server.plist

CONTEXT_MENU_STATUS="Skipped (--no-context-menu)"
if [ "$INSTALL_CONTEXT_MENU" -eq 1 ] && [ -f "$DIR/bin/airbridge.js" ]; then
    if "$NODE_BIN" "$DIR/bin/airbridge.js" install-context-menu >/dev/null 2>&1; then
        CONTEXT_MENU_STATUS="Installed (Finder Quick Action: Send with AirBridge)"
    else
        CONTEXT_MENU_STATUS="Failed (run: node bin/airbridge.js install-context-menu)"
    fi
fi

# Wait briefly for daemon to initialize port
sleep 1.2

ACTIVE_PORT="${PORT:-}"
if [ -z "$ACTIVE_PORT" ] && [ -x "$NODE_BIN" ]; then
    ACTIVE_PORT=$("$NODE_BIN" -e '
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
ACTIVE_PORT=${ACTIVE_PORT:-5050}

PRIMARY_IP=$(ipconfig getifaddr en0 2>/dev/null || echo "localhost")
if command -v curl &>/dev/null; then
    INFO=$(curl -s "http://localhost:${ACTIVE_PORT}/api/info" 2>/dev/null || echo "")
    if [ -n "$INFO" ]; then
        DETECTED_IP=$(echo "$INFO" | grep -o '"primaryIp":"[^"]*' | cut -d'"' -f4)
        if [ -n "$DETECTED_IP" ]; then
            PRIMARY_IP="$DETECTED_IP"
        fi
    fi
fi

echo ""
echo "============================================================"
echo "   AirBridge: Background Auto-Start Service Installed!      "
echo "============================================================"
echo ""
echo "  Host (This Mac):         http://localhost:${ACTIVE_PORT}"
echo "  Office / Mobile Devices: http://${PRIMARY_IP}:${ACTIVE_PORT}"
echo "  Save Directory:          ~/Downloads/AirBridge"
echo "  Context Menu:            ${CONTEXT_MENU_STATUS}"
echo ""
echo "  [Status] Running silently in the background 24/7."
echo "  AirBridge starts automatically whenever this Mac boots."
echo "  Opening http://localhost:${ACTIVE_PORT} in your browser..."
echo "============================================================"
echo ""

open "http://localhost:${ACTIVE_PORT}" 2>/dev/null || true

