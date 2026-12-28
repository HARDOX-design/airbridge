#!/usr/bin/env bash
set -euo pipefail

REPO="${AIRBRIDGE_REPO:-ursishant/airbridge}"
PORT="${AIRBRIDGE_PORT:-5050}"
HTTPS_PORT="${AIRBRIDGE_HTTPS_PORT:-5443}"
INSTALL_DIR="${AIRBRIDGE_BIN_DIR:-$HOME/.local/bin}"
APP_BASE_DIR="${AIRBRIDGE_APP_DIR:-/Applications}"
APP_NAME="${AIRBRIDGE_APP_NAME:-AirBridge.app}"
BIN_PATH="$INSTALL_DIR/airbridge"
DATA_DIR="${AIRBRIDGE_DATA_DIR:-$HOME/.airbridge}"
UPLOADS_DIR="${AIRBRIDGE_UPLOADS_DIR:-$HOME/Downloads/AirBridge}"
LOG_DIR="$HOME/Library/Logs/AirBridge"
LAUNCH_AGENT="$HOME/Library/LaunchAgents/com.airbridge.server.plist"
SYSTEMD_UNIT="$HOME/.config/systemd/user/airbridge.service"
AUTOSTART_DESKTOP="$HOME/.config/autostart/airbridge.desktop"

FROM_BIN=""
RELEASE_TAG=""
ENABLE_AUTOSTART=1
OPEN_BROWSER=1
DO_UNINSTALL=0

usage() {
  cat <<EOF
Usage: install.sh [options]

One-step installer for AirBridge (standalone binary, zero Node.js required).

Options:
  --from <path>       Install from a local AirBridge binary instead of downloading
  --tag <tag>         Download a specific GitHub Release tag (default: latest Go release)
  --port <port>       HTTP port (default: 5050)
  --https-port <port> HTTPS port (default: 5443)
  --app-dir <dir>     macOS .app install directory (default: /Applications)
  --app-name <name>   macOS .app bundle name (default: AirBridge.app)
  --no-autostart      Do not register login auto-start service
  --no-open           Do not open the browser after install
  --uninstall         Stop service and remove installed binary/app (keeps downloaded files)
  -h, --help          Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from)
      FROM_BIN="${2:-}"
      shift 2
      ;;
    --tag)
      RELEASE_TAG="${2:-}"
      shift 2
      ;;
    --port)
      PORT="${2:-}"
      shift 2
      ;;
    --https-port)
      HTTPS_PORT="${2:-}"
      shift 2
      ;;
    --app-dir)
      APP_BASE_DIR="${2:-}"
      shift 2
      ;;
    --app-name)
      APP_NAME="${2:-}"
      shift 2
      ;;
    --no-autostart)
      ENABLE_AUTOSTART=0
      shift
      ;;
    --no-open)
      OPEN_BROWSER=0
      shift
      ;;
    --uninstall)
      DO_UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

case "$PORT" in
  ''|*[!0-9]*)
    echo "error: invalid --port value: $PORT" >&2
    exit 1
    ;;
esac
case "$HTTPS_PORT" in
  ''|*[!0-9]*)
    echo "error: invalid --https-port value: $HTTPS_PORT" >&2
    exit 1
    ;;
esac

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"
case "$OS_RAW" in
  Darwin) OS_LABEL="macos" ;;
  Linux)  OS_LABEL="linux" ;;
  *)
    echo "error: unsupported OS: $OS_RAW (on Windows, run install.ps1)" >&2
    exit 1
    ;;
esac
case "$ARCH_RAW" in
  arm64|aarch64) ARCH_LABEL="arm64" ;;
  x86_64|amd64)  ARCH_LABEL="x64" ;;
  *)
    echo "error: unsupported architecture: $ARCH_RAW" >&2
    exit 1
    ;;
esac
ASSET_SUFFIX="${OS_LABEL}-${ARCH_LABEL}.tar.xz"

uninstall_airbridge() {
  echo "Uninstalling AirBridge..."
  if [[ "$OS_LABEL" == "macos" ]]; then
    if [[ -f "$LAUNCH_AGENT" ]]; then
      launchctl unload "$LAUNCH_AGENT" 2>/dev/null || true
      rm -f "$LAUNCH_AGENT"
    fi
    rm -rf "${APP_BASE_DIR:?}/${APP_NAME:?}"
  else
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now airbridge.service 2>/dev/null || true
    fi
    rm -f "$SYSTEMD_UNIT" "$AUTOSTART_DESKTOP"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload 2>/dev/null || true
    fi
  fi
  rm -f "$BIN_PATH"
  echo "Removed binary and app bundle. Saved files in $UPLOADS_DIR were kept."
}

if [[ "$DO_UNINSTALL" -eq 1 ]]; then
  uninstall_airbridge
  exit 0
fi

sha256_file() {
  local output digest
  if command -v shasum >/dev/null 2>&1; then
    output="$(shasum -a 256 "$1")" || return 1
  elif command -v sha256sum >/dev/null 2>&1; then
    output="$(sha256sum "$1")" || return 1
  else
    echo "error: shasum or sha256sum is required to verify download integrity" >&2
    return 1
  fi
  read -r digest _ <<< "$output"
  printf '%s\n' "$digest" | tr '[:upper:]' '[:lower:]'
}

lookup_sha256_entry() {
  local sums_file="$1"
  local target="$2"
  local line digest fname
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    if [[ -z "$line" || "$line" == \#* ]]; then
      continue
    fi
    digest="${line%%[[:space:]]*}"
    fname="${line#"$digest"}"
    if [[ "$fname" == "$line" || -z "$fname" ]]; then
      continue
    fi
    fname="${fname#"${fname%%[![:space:]]*}"}"
    fname="${fname%"${fname##*[![:space:]]}"}"
    if [[ "$fname" == \** ]]; then
      fname="${fname#\*}"
    fi
    if [[ "$fname" == "$target" ]]; then
      printf '%s\n' "$digest" | tr '[:upper:]' '[:lower:]'
      return 0
    fi
  done < "$sums_file"
  return 1
}

parse_release_assets() {
  local suffix="$1"
  if command -v jq >/dev/null 2>&1; then
    local out
    out="$(jq -r --arg suffix "$suffix" '
      (if type == "array" then . else [.] end)
      | map(select((.draft // false) | not))
      | map(
          . as $rel
          | (($rel.assets // []) | map(select((.name // "") | endswith($suffix))) | .[0]) as $match
          | (($rel.assets // []) | map(select((.name // "") == "SHA256SUMS.txt")) | .[0]) as $sums
          | select($match != null)
          | "\($match.browser_download_url) \($sums.browser_download_url // "-") \($match.name)"
        )
      | .[0] // empty
    ')"
    if [[ -n "$out" ]]; then
      printf '%s\n' "$out"
      return 0
    fi
    return 1
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
suffix = sys.argv[1]
data = json.load(sys.stdin)
releases = [data] if isinstance(data, dict) else data
for rel in releases:
    if rel.get("draft"):
        continue
    assets = rel.get("assets") or []
    match = next((a for a in assets if str(a.get("name", "")).endswith(suffix)), None)
    sums = next((a for a in assets if a.get("name") == "SHA256SUMS.txt"), None)
    if match:
        print(match["browser_download_url"], sums["browser_download_url"] if sums else "-", match["name"])
        sys.exit(0)
sys.exit(1)
' "$suffix"
  elif command -v awk >/dev/null 2>&1; then
    awk -v suffix="$suffix" '
      function ends_with(str, sfx) {
        return length(str) >= length(sfx) && substr(str, length(str) - length(sfx) + 1) == sfx
      }
      function basename(url,   n, parts) {
        n = split(url, parts, "/")
        return parts[n]
      }
      function flush_release() {
        if (!is_draft && match_url != "") {
          print match_url, (sums_url != "" ? sums_url : "-"), match_name
          found = 1
          exit 0
        }
        is_draft = 0
        match_url = ""
        match_name = ""
        sums_url = ""
        seen_release_marker = 0
      }
      {
        s = $0
        while (match(s, /"draft"[[:space:]]*:[[:space:]]*(true|false)|"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]+"/)) {
          if (RSTART > 1 && substr(s, RSTART - 1, 1) == "\\") {
            s = substr(s, RSTART + 1)
            continue
          }
          tok = substr(s, RSTART, RLENGTH)
          s = substr(s, RSTART + RLENGTH)
          if (substr(tok, 1, 7) == "\"draft\"") {
            if (seen_release_marker) {
              flush_release()
            }
            seen_release_marker = 1
            is_draft = (tok ~ /true$/) ? 1 : 0
          } else {
            sub(/^"browser_download_url"[[:space:]]*:[[:space:]]*"/, "", tok)
            sub(/"$/, "", tok)
            fname = basename(tok)
            if (ends_with(fname, suffix) && match_url == "") {
              match_url = tok
              match_name = fname
            } else if (fname == "SHA256SUMS.txt" && sums_url == "") {
              sums_url = tok
            }
          }
        }
      }
      END {
        if (!found) {
          flush_release()
          exit 1
        }
      }
    '
  else
    echo "error: jq, python3, or awk is required to parse GitHub release metadata" >&2
    return 1
  fi
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

SOURCE_BIN=""
if [[ -n "$FROM_BIN" ]]; then
  if [[ ! -f "$FROM_BIN" ]]; then
    echo "error: binary not found: $FROM_BIN" >&2
    exit 1
  fi
  SOURCE_BIN="$FROM_BIN"
  echo "Installing from local binary: $FROM_BIN"
else
  if ! command -v curl >/dev/null 2>&1; then
    echo "error: curl is required to download AirBridge" >&2
    exit 1
  fi
  if ! command -v tar >/dev/null 2>&1; then
    echo "error: tar is required to extract AirBridge" >&2
    exit 1
  fi
  if ! command -v jq >/dev/null 2>&1 && ! command -v python3 >/dev/null 2>&1 && ! command -v awk >/dev/null 2>&1; then
    echo "error: jq, python3, or awk is required to parse GitHub release metadata" >&2
    exit 1
  fi
  if ! command -v shasum >/dev/null 2>&1 && ! command -v sha256sum >/dev/null 2>&1; then
    echo "error: shasum or sha256sum is required to verify AirBridge downloads" >&2
    exit 1
  fi

  API_URL="https://api.github.com/repos/$REPO/releases"
  if [[ -n "$RELEASE_TAG" ]]; then
    API_URL="https://api.github.com/repos/$REPO/releases/tags/$RELEASE_TAG"
  fi

  echo "Fetching release metadata from GitHub ($REPO)..."
  REL_JSON="$(curl -fsSL "$API_URL")"
  PARSED_ASSETS="$(parse_release_assets "$ASSET_SUFFIX" <<< "$REL_JSON" || true)"
  read -r ASSET_URL SUMS_URL ASSET_NAME <<< "$PARSED_ASSETS"

  if [[ -z "${ASSET_URL:-}" ]]; then
    echo "error: could not find release asset ending in $ASSET_SUFFIX" >&2
    exit 1
  fi
  if [[ -z "${SUMS_URL:-}" || "${SUMS_URL:-}" == "-" ]]; then
    echo "error: release is missing SHA256SUMS.txt; refusing to install unverified archive" >&2
    exit 1
  fi

  echo "Downloading $ASSET_NAME..."
  curl -fsSL "$ASSET_URL" -o "$TMP_DIR/$ASSET_NAME"
  curl -fsSL "$SUMS_URL" -o "$TMP_DIR/SHA256SUMS.txt"

  EXPECTED="$(lookup_sha256_entry "$TMP_DIR/SHA256SUMS.txt" "$ASSET_NAME" || true)"
  if [[ -z "$EXPECTED" ]]; then
    echo "error: SHA256SUMS.txt does not contain an entry for $ASSET_NAME" >&2
    exit 1
  fi
  if [[ ! "$EXPECTED" =~ ^[0-9a-f]{64}$ ]]; then
    echo "error: invalid SHA-256 digest for $ASSET_NAME in SHA256SUMS.txt" >&2
    exit 1
  fi
  if ! ACTUAL="$(sha256_file "$TMP_DIR/$ASSET_NAME")" || [[ ! "$ACTUAL" =~ ^[0-9a-f]{64}$ ]]; then
    echo "error: failed to compute SHA-256 digest for $ASSET_NAME" >&2
    exit 1
  fi
  if [[ "$EXPECTED" != "$ACTUAL" ]]; then
    echo "error: SHA-256 verification failed for $ASSET_NAME (expected $EXPECTED, got $ACTUAL)" >&2
    exit 1
  fi
  echo "SHA-256 verified."

  tar -xJf "$TMP_DIR/$ASSET_NAME" -C "$TMP_DIR"
  SOURCE_BIN="$(find "$TMP_DIR" -maxdepth 2 -type f -name 'AirBridge-*' ! -name '*.tar.xz' ! -name '*.zip' | head -n 1)"
  if [[ -z "$SOURCE_BIN" ]]; then
    echo "error: extracted archive did not contain an AirBridge binary" >&2
    exit 1
  fi
fi

mkdir -p "$INSTALL_DIR" "$DATA_DIR" "$UPLOADS_DIR"
cp "$SOURCE_BIN" "$BIN_PATH"
chmod 755 "$BIN_PATH"

if [[ "$OS_LABEL" == "macos" ]]; then
  xattr -d com.apple.quarantine "$BIN_PATH" 2>/dev/null || true
  if command -v codesign >/dev/null 2>&1; then
    codesign --force --sign - "$BIN_PATH" >/dev/null 2>&1 || true
  fi

  SCRIPT_DIR=""
  if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  fi
  ICON_SRC=""
  if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/../AirBridge.app/Contents/Resources/AirBridge.icns" ]]; then
    ICON_SRC="$SCRIPT_DIR/../AirBridge.app/Contents/Resources/AirBridge.icns"
  else
    EXTRACTED_ICON="$(find "$TMP_DIR" -maxdepth 3 -type f -name 'AirBridge.icns' 2>/dev/null | head -n 1 || true)"
    if [[ -n "$EXTRACTED_ICON" && -s "$EXTRACTED_ICON" ]]; then
      ICON_SRC="$EXTRACTED_ICON"
    elif command -v curl >/dev/null 2>&1; then
      ICON_DOWNLOAD="$TMP_DIR/AirBridge.icns"
      ICON_REF="${RELEASE_TAG:-main}"
      if [[ -n "${AIRBRIDGE_ICON_URL:-}" ]]; then
        if curl -fsSL "$AIRBRIDGE_ICON_URL" -o "$ICON_DOWNLOAD" 2>/dev/null && [[ -s "$ICON_DOWNLOAD" ]]; then
          ICON_SRC="$ICON_DOWNLOAD"
        fi
      else
        if curl -fsSL "https://raw.githubusercontent.com/$REPO/$ICON_REF/AirBridge.app/Contents/Resources/AirBridge.icns" -o "$ICON_DOWNLOAD" 2>/dev/null && [[ -s "$ICON_DOWNLOAD" ]]; then
          ICON_SRC="$ICON_DOWNLOAD"
        elif [[ "$ICON_REF" != "main" ]] && curl -fsSL "https://raw.githubusercontent.com/$REPO/main/AirBridge.app/Contents/Resources/AirBridge.icns" -o "$ICON_DOWNLOAD" 2>/dev/null && [[ -s "$ICON_DOWNLOAD" ]]; then
          ICON_SRC="$ICON_DOWNLOAD"
        fi
      fi
    fi
  fi

  APP_BUNDLE="$APP_BASE_DIR/$APP_NAME"
  mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
  cp "$BIN_PATH" "$APP_BUNDLE/Contents/MacOS/airbridge-engine"
  chmod 755 "$APP_BUNDLE/Contents/MacOS/airbridge-engine"
  ICON_PLIST_ENTRY=""
  if [[ -n "$ICON_SRC" && -s "$ICON_SRC" ]]; then
    cp "$ICON_SRC" "$APP_BUNDLE/Contents/Resources/AirBridge.icns"
    ICON_PLIST_ENTRY=$'    <key>CFBundleIconFile</key>\n    <string>AirBridge</string>\n'
  fi

  cat <<PLIST > "$APP_BUNDLE/Contents/Info.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>AirBridge</string>
${ICON_PLIST_ENTRY}    <key>CFBundleIdentifier</key>
    <string>com.airbridge.go</string>
    <key>CFBundleName</key>
    <string>AirBridge</string>
    <key>CFBundleDisplayName</key>
    <string>AirBridge</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>2.0.0</string>
    <key>CFBundleVersion</key>
    <string>1</string>
    <key>LSMinimumSystemVersion</key>
    <string>12.0</string>
    <key>NSHighResolutionCapable</key>
    <true/>
</dict>
</plist>
PLIST

  cat <<LAUNCHER > "$APP_BUNDLE/Contents/MacOS/AirBridge"
#!/usr/bin/env bash
set -euo pipefail
SELF_DIR="\$(cd "\$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
ENGINE="\$SELF_DIR/airbridge-engine"
PORT="\${PORT:-$PORT}"
HTTPS_PORT="\${HTTPS_PORT:-$HTTPS_PORT}"
LOG_DIR="\$HOME/Library/Logs/AirBridge"
mkdir -p "\$LOG_DIR" "$DATA_DIR" "$UPLOADS_DIR"
chmod 700 "\$LOG_DIR"

if ! curl -sf "http://127.0.0.1:\${PORT}/api/health" >/dev/null 2>&1; then
  PORT="\$PORT" HTTPS_PORT="\$HTTPS_PORT" \\
    AIRBRIDGE_UPLOADS_DIR="$UPLOADS_DIR" \\
    AIRBRIDGE_DATA_DIR="$DATA_DIR" \\
    AUTO_OPEN=false \\
    nohup "\$ENGINE" >> "\$LOG_DIR/airbridge-go.log" 2>&1 &
  for _ in {1..24}; do
    if curl -sf "http://127.0.0.1:\${PORT}/api/health" >/dev/null 2>&1; then
      break
    fi
    sleep 0.25
  done
fi

URL="http://localhost:\${PORT}"
if [ -d "/Applications/Google Chrome.app" ]; then
  open -na "/Applications/Google Chrome.app" --args --app="\$URL" --window-size=1150,820
elif [ -d "/Applications/Brave Browser.app" ]; then
  open -na "/Applications/Brave Browser.app" --args --app="\$URL" --window-size=1150,820
elif [ -d "/Applications/Microsoft Edge.app" ]; then
  open -na "/Applications/Microsoft Edge.app" --args --app="\$URL" --window-size=1150,820
else
  open "\$URL"
fi
LAUNCHER
  chmod 755 "$APP_BUNDLE/Contents/MacOS/AirBridge"
  xattr -dr com.apple.quarantine "$APP_BUNDLE" 2>/dev/null || true
  if command -v codesign >/dev/null 2>&1; then
    codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true
  fi
  echo "Created macOS app bundle: $APP_BUNDLE"

  if [[ "$ENABLE_AUTOSTART" -eq 1 ]]; then
    mkdir -p "$(dirname "$LAUNCH_AGENT")" "$LOG_DIR"
    chmod 700 "$LOG_DIR"
    cat <<AGENT > "$LAUNCH_AGENT"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.airbridge.server</string>
    <key>ProgramArguments</key>
    <array>
        <string>$BIN_PATH</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PORT</key>
        <string>$PORT</string>
        <key>HTTPS_PORT</key>
        <string>$HTTPS_PORT</string>
        <key>AIRBRIDGE_UPLOADS_DIR</key>
        <string>$UPLOADS_DIR</string>
        <key>AIRBRIDGE_DATA_DIR</key>
        <string>$DATA_DIR</string>
        <key>AUTO_OPEN</key>
        <string>false</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>$LOG_DIR/airbridge-go.log</string>
    <key>StandardErrorPath</key>
    <string>$LOG_DIR/airbridge-go.log</string>
</dict>
</plist>
AGENT
    launchctl unload "$LAUNCH_AGENT" 2>/dev/null || true
    launchctl load "$LAUNCH_AGENT"
    echo "Enabled background LaunchAgent: $LAUNCH_AGENT"
  fi
fi

LINUX_SERVICE_STARTED=0
if [[ "$OS_LABEL" != "macos" ]]; then
  if [[ "$ENABLE_AUTOSTART" -eq 1 ]]; then
    mkdir -p "$(dirname "$SYSTEMD_UNIT")"
    cat <<UNIT > "$SYSTEMD_UNIT"
[Unit]
Description=AirBridge Local File Transfer Server
After=network-online.target

[Service]
Type=simple
ExecStart=$BIN_PATH
Environment=PORT=$PORT
Environment=HTTPS_PORT=$HTTPS_PORT
Environment=AIRBRIDGE_UPLOADS_DIR=$UPLOADS_DIR
Environment=AIRBRIDGE_DATA_DIR=$DATA_DIR
Environment=AUTO_OPEN=false
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
UNIT
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload 2>/dev/null || true
      if systemctl --user enable --now airbridge.service 2>/dev/null; then
        LINUX_SERVICE_STARTED=1
        echo "Enabled systemd user service: airbridge.service"
      fi
    fi
  fi
fi

if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  UNINSTALL_CMD="$0 --uninstall"
else
  UNINSTALL_REF="${RELEASE_TAG:-main}"
  UNINSTALL_CMD="curl -fsSL https://raw.githubusercontent.com/$REPO/$UNINSTALL_REF/server-go/install.sh | bash -s -- --uninstall"
fi

echo ""
echo "============================================================"
echo "   AirBridge installed successfully (no Node.js required)"
echo "============================================================"
echo "  Binary:    $BIN_PATH"
if [[ "$OS_LABEL" == "macos" ]]; then
  echo "  App:       $APP_BASE_DIR/$APP_NAME"
fi
echo "  Host URL:  http://localhost:$PORT"
echo "  Save Dir:  $UPLOADS_DIR"
echo "  Uninstall: $UNINSTALL_CMD"
echo "============================================================"

if [[ "$OPEN_BROWSER" -eq 1 ]]; then
  if [[ "$OS_LABEL" == "macos" ]]; then
    open "$APP_BASE_DIR/$APP_NAME" 2>/dev/null || open "http://localhost:$PORT" 2>/dev/null || true
  elif command -v xdg-open >/dev/null 2>&1 && command -v curl >/dev/null 2>&1; then
    HEALTH_OK=0
    if [[ "$LINUX_SERVICE_STARTED" -eq 1 ]]; then
      for _ in {1..12}; do
        if curl -sf --max-time 1 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
          HEALTH_OK=1
          break
        fi
        sleep 0.25
      done
    elif curl -sf --max-time 1 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
      HEALTH_OK=1
    fi
    if [[ "$HEALTH_OK" -eq 1 ]]; then
      xdg-open "http://localhost:$PORT" >/dev/null 2>&1 || true
    fi
  fi
fi
