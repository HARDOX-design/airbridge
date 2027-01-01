#!/usr/bin/env bash
set -euo pipefail
# GENERATED FILE - DO NOT EDIT DIRECTLY.
# Edit scripts/lib/installer-common.sh and regenerate with:
#   node scripts/generate-installers.mjs

INSTALLER_DEFAULT_CHANNEL="stable"
INSTALLER_ALLOW_CHANNEL_FLAG=1
INSTALLER_UNSUPPORTED_OS_HINT="on Windows, download the ZIP from GitHub Releases or run server-go/install.ps1 for Go beta"
INSTALLER_MISSING_GO_RELEASE_LABEL="Go beta release"
INSTALLER_MISSING_GO_RELEASE_HINT="pass --channel go-beta --tag <tag> to install a specific beta release"
INSTALLER_FETCH_WITH_CHANNEL=1
INSTALLER_LOCAL_ICON_RELPATH="AirBridge.app/Contents/Resources/AirBridge.icns"
INSTALLER_UNINSTALL_SCRIPT_PATH="install.sh"
: "${INSTALLER_DEFAULT_CHANNEL:=stable}"
: "${INSTALLER_ALLOW_CHANNEL_FLAG:=1}"
: "${INSTALLER_UNSUPPORTED_OS_HINT:=on Windows, download the ZIP from GitHub Releases or run server-go/install.ps1 for Go beta}"
: "${INSTALLER_MISSING_GO_RELEASE_LABEL:=Go beta release}"
: "${INSTALLER_MISSING_GO_RELEASE_HINT:=pass --channel go-beta --tag <tag> to install a specific beta release}"
: "${INSTALLER_FETCH_WITH_CHANNEL:=1}"
: "${INSTALLER_LOCAL_ICON_RELPATH:=AirBridge.app/Contents/Resources/AirBridge.icns}"
: "${INSTALLER_UNINSTALL_SCRIPT_PATH:=install.sh}"

REPO="${AIRBRIDGE_REPO:-ursishant/airbridge}"
PORT="${AIRBRIDGE_PORT:-5050}"
HTTPS_PORT="${AIRBRIDGE_HTTPS_PORT:-5443}"
INSTALL_DIR="${AIRBRIDGE_BIN_DIR:-$HOME/.local/bin}"
APP_BASE_DIR="${AIRBRIDGE_APP_DIR:-/Applications}"
APP_NAME="${AIRBRIDGE_APP_NAME:-AirBridge.app}"
BIN_PATH="$INSTALL_DIR/airbridge-server"
LEGACY_BIN_PATH="$INSTALL_DIR/airbridge"
DATA_DIR="${AIRBRIDGE_DATA_DIR:-$HOME/.airbridge}"
UPLOADS_DIR="${AIRBRIDGE_UPLOADS_DIR:-$HOME/Downloads/AirBridge}"
ENGINE_MARKER_FILE="$DATA_DIR/.install-engine"
GO_RELEASE_MARKER="airbridge-go-release.json"

CHANNEL="$INSTALLER_DEFAULT_CHANNEL"
CHANNEL_EXPLICIT=0
FROM_BIN=""
RELEASE_TAG=""
ENABLE_AUTOSTART=0
OPEN_BROWSER=1
DO_UNINSTALL=0

OS_LABEL=""
ARCH_LABEL=""
ASSET_SUFFIX=""
TMP_DIR=""
STAGED_BIN=""
STAGED_TRAY=""
SOURCE_BIN=""
HAS_GO_MARKER=0
IS_GO_RELEASE=0
ICON_SRC=""

usage() {
  if [[ "$INSTALLER_ALLOW_CHANNEL_FLAG" -eq 1 ]]; then
    cat <<EOF
Usage: install.sh [options]

One-step installer for AirBridge (standalone binary, zero Node.js required).
Installs the verified binary to $INSTALL_DIR/airbridge-server without enabling login autostart by default.

Options:
  --channel <name>    Release channel: stable (default, GitHub releases/latest) or go-beta
  --tag <tag>         Download a specific GitHub Release tag (e.g. v1.2.0 or go-beta-1)
  --from <path>       Install from a local AirBridge binary instead of downloading
  --port <port>       HTTP port for Go beta installer (default: 5050)
  --https-port <port> HTTPS port for Go beta installer (default: 5443)
  --app-dir <dir>     macOS .app install directory for Go beta (default: /Applications)
  --app-name <name>   macOS .app bundle name for Go beta (default: AirBridge.app)
  --autostart         Opt in to registering a login auto-start service (Pure-Go builds)
  --no-autostart      Do not register a login auto-start service (default)
  --no-open           Do not open the browser after Go beta install
  --uninstall         Remove installed AirBridge binary/app (keeps downloaded files)
  -h, --help          Show this help
EOF
  else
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
  --autostart         Opt in to registering login auto-start service
  --no-autostart      Do not register login auto-start service (default)
  --no-open           Do not open the browser after install
  --uninstall         Stop service and remove installed binary/app (keeps downloaded files)
  -h, --help          Show this help
EOF
  fi
}

require_option_value() {
  local opt="$1"
  local arg_count="$2"
  local val="${3:-}"
  if [[ "$arg_count" -lt 2 || -z "$val" ]]; then
    echo "error: option $opt requires a non-empty value" >&2
    usage >&2
    exit 1
  fi
}

parse_installer_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --channel)
        if [[ "$INSTALLER_ALLOW_CHANNEL_FLAG" -ne 1 ]]; then
          echo "Unknown option: $1" >&2
          usage >&2
          exit 1
        fi
        require_option_value "$1" "$#" "${2:-}"
        CHANNEL="$2"
        CHANNEL_EXPLICIT=1
        shift 2
        ;;
      --from)
        require_option_value "$1" "$#" "${2:-}"
        FROM_BIN="$2"
        shift 2
        ;;
      --tag)
        require_option_value "$1" "$#" "${2:-}"
        RELEASE_TAG="$2"
        shift 2
        ;;
      --port)
        require_option_value "$1" "$#" "${2:-}"
        PORT="$2"
        shift 2
        ;;
      --https-port)
        require_option_value "$1" "$#" "${2:-}"
        HTTPS_PORT="$2"
        shift 2
        ;;
      --app-dir)
        require_option_value "$1" "$#" "${2:-}"
        APP_BASE_DIR="$2"
        shift 2
        ;;
      --app-name)
        require_option_value "$1" "$#" "${2:-}"
        APP_NAME="$2"
        shift 2
        ;;
      --autostart)
        ENABLE_AUTOSTART=1
        shift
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
}

validate_installer_options() {
  case "$CHANNEL" in
    stable|go-beta) ;;
    *)
      echo "error: invalid --channel value: $CHANNEL (expected 'stable' or 'go-beta')" >&2
      exit 1
      ;;
  esac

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
}

detect_platform() {
  local os_raw arch_raw
  os_raw="$(uname -s)"
  arch_raw="$(uname -m)"
  case "$os_raw" in
    Darwin) OS_LABEL="macos" ;;
    Linux)  OS_LABEL="linux" ;;
    *)
      echo "error: unsupported OS: $os_raw ($INSTALLER_UNSUPPORTED_OS_HINT)" >&2
      exit 1
      ;;
  esac
  case "$arch_raw" in
    arm64|aarch64) ARCH_LABEL="arm64" ;;
    x86_64|amd64)  ARCH_LABEL="x64" ;;
    *)
      echo "error: unsupported architecture: $arch_raw" >&2
      exit 1
      ;;
  esac
  ASSET_SUFFIX="${OS_LABEL}-${ARCH_LABEL}.tar.xz"
}

is_node_cli_script() {
  local candidate="$1"
  if [[ ! -f "$candidate" ]]; then
    return 1
  fi
  local first_line=""
  IFS= read -r first_line < "$candidate" 2>/dev/null || true
  case "$first_line" in
    '#!'*node*)
      return 0
      ;;
  esac
  return 1
}

is_node_sea_binary() {
  local candidate="$1"
  [[ -f "$candidate" && ! -L "$candidate" ]] \
    && command -v grep >/dev/null 2>&1 \
    && LC_ALL=C grep -aq 'NODE_SEA_BLOB' "$candidate" 2>/dev/null
}

is_legacy_go_binary() {
  local recorded_engine="${1:-}"
  if [[ ! -f "$LEGACY_BIN_PATH" || -L "$LEGACY_BIN_PATH" ]] || is_node_cli_script "$LEGACY_BIN_PATH"; then
    return 1
  fi
  if [[ ! -e "$BIN_PATH" && "$recorded_engine" == "go" && -x "$LEGACY_BIN_PATH" ]]; then
    return 0
  fi
  probe_is_go_binary "$LEGACY_BIN_PATH"
}

is_legacy_node_sea_binary() {
  local recorded_engine="${1:-}"
  if [[ ! -f "$LEGACY_BIN_PATH" || -L "$LEGACY_BIN_PATH" ]] || is_node_cli_script "$LEGACY_BIN_PATH"; then
    return 1
  fi
  if is_node_sea_binary "$LEGACY_BIN_PATH"; then
    return 0
  fi
  if [[ ! -e "$BIN_PATH" && "$recorded_engine" == "node-sea" ]]; then
    return 0
  fi
  return 1
}

uninstall_go_binary() {
  local target_bin="$1"
  local keep_binary="${2:-0}"
  local uninstall_args=(
    uninstall
    --bin-path "$target_bin"
    --data-dir "$DATA_DIR"
    --uploads-dir "$UPLOADS_DIR"
  )
  if [[ "$keep_binary" -eq 1 ]]; then
    uninstall_args+=(--keep-binary)
  fi
  if [[ "$OS_LABEL" == "macos" ]]; then
    uninstall_args+=(--app-dir "$APP_BASE_DIR" --app-name "$APP_NAME")
  fi
  "$target_bin" "${uninstall_args[@]}"
}

uninstall_airbridge() {
  local recorded_engine=""
  if [[ -f "$ENGINE_MARKER_FILE" ]]; then
    recorded_engine="$(cat "$ENGINE_MARKER_FILE" 2>/dev/null || true)"
  fi

  local removed_any=0

  if [[ -x "$BIN_PATH" && ( "$recorded_engine" == "go" || ( -z "$recorded_engine" && "$CHANNEL" == "go-beta" ) ) ]]; then
    uninstall_go_binary "$BIN_PATH" 0
    rm -f "$ENGINE_MARKER_FILE"
    removed_any=1
  elif [[ -e "$BIN_PATH" || -e "$INSTALL_DIR/airbridge-tray" ]]; then
    rm -f "$BIN_PATH" "$INSTALL_DIR/airbridge-tray" "$ENGINE_MARKER_FILE"
    echo "Removed AirBridge binary from $BIN_PATH. Saved files in $UPLOADS_DIR were kept."
    removed_any=1
  fi

  if is_legacy_go_binary "$recorded_engine"; then
    if [[ -x "$LEGACY_BIN_PATH" ]]; then
      uninstall_go_binary "$LEGACY_BIN_PATH" 0
    fi
    rm -f "$LEGACY_BIN_PATH" "$INSTALL_DIR/airbridge-tray" "$ENGINE_MARKER_FILE"
    removed_any=1
  elif is_legacy_node_sea_binary "$recorded_engine"; then
    rm -f "$LEGACY_BIN_PATH" "$INSTALL_DIR/airbridge-tray" "$ENGINE_MARKER_FILE"
    echo "Removed legacy AirBridge server binary from $LEGACY_BIN_PATH. Saved files in $UPLOADS_DIR were kept."
    removed_any=1
  fi

  if [[ "$removed_any" -eq 0 ]]; then
    echo "AirBridge binary not found at $BIN_PATH (already uninstalled). Saved files in $UPLOADS_DIR were kept."
  fi
}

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
  local require_marker="${2:-0}"
  local go_marker="$GO_RELEASE_MARKER"
  if command -v jq >/dev/null 2>&1; then
    local out
    out="$(jq -r --arg suffix "$suffix" --arg marker "$go_marker" --arg require_marker "$require_marker" '
      (if type == "array" then . else [.] end)
      | map(select((.draft // false) | not))
      | map(
          . as $rel
          | ($rel.assets // []) as $assets
          | (($assets | map(select((.name // "") == $marker)) | length) > 0) as $has_marker
          | ($assets | map(select((.name // "") | endswith($suffix))) | .[0]) as $match
          | ($assets | map(select((.name // "") == "SHA256SUMS.txt")) | .[0]) as $sums
          | select(($require_marker != "1" or $has_marker) and $match != null)
          | "\($match.browser_download_url) \($sums.browser_download_url // "-") \($match.name) \(if $has_marker then 1 else 0 end)"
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
require_marker = sys.argv[2] == "1"
go_marker = sys.argv[3]
data = json.load(sys.stdin)
releases = [data] if isinstance(data, dict) else data
for rel in releases:
    if rel.get("draft"):
        continue
    assets = rel.get("assets") or []
    has_marker = any(a.get("name") == go_marker for a in assets)
    if require_marker and not has_marker:
        continue
    match = next((a for a in assets if str(a.get("name", "")).endswith(suffix)), None)
    sums = next((a for a in assets if a.get("name") == "SHA256SUMS.txt"), None)
    if match:
        print(
            match["browser_download_url"],
            sums["browser_download_url"] if sums else "-",
            match["name"],
            "1" if has_marker else "0",
        )
        sys.exit(0)
sys.exit(1)
' "$suffix" "$require_marker" "$go_marker"
  elif command -v awk >/dev/null 2>&1; then
    awk -v suffix="$suffix" -v require_marker="$require_marker" -v go_marker="$go_marker" '
      function ends_with(str, sfx) {
        return length(str) >= length(sfx) && substr(str, length(str) - length(sfx) + 1) == sfx
      }
      function basename(url,   n, parts) {
        n = split(url, parts, "/")
        return parts[n]
      }
      function flush_release() {
        if (!is_draft && (require_marker != "1" || has_marker) && match_url != "") {
          print match_url, (sums_url != "" ? sums_url : "-"), match_name, (has_marker ? "1" : "0")
          found = 1
          exit 0
        }
        is_draft = 0
        has_marker = 0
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
            if (fname == go_marker) {
              has_marker = 1
            } else if (ends_with(fname, suffix) && match_url == "") {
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

cleanup() {
  if [[ -n "$STAGED_BIN" && -e "$STAGED_BIN" ]]; then
    rm -f "$STAGED_BIN"
  fi
  if [[ -n "$STAGED_TRAY" && -e "$STAGED_TRAY" ]]; then
    rm -f "$STAGED_TRAY"
  fi
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}

download_and_verify_release() {
  if ! command -v curl >/dev/null 2>&1; then
    echo "error: curl is required to download AirBridge" >&2
    exit 1
  fi
  if ! command -v tar >/dev/null 2>&1; then
    echo "error: tar is required to extract AirBridge" >&2
    exit 1
  fi
  if ! command -v xz >/dev/null 2>&1; then
    echo "error: xz is required to extract AirBridge (.tar.xz archives); install xz-utils/xz and retry" >&2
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

  local api_url require_go_marker=0
  if [[ -n "$RELEASE_TAG" ]]; then
    api_url="https://api.github.com/repos/$REPO/releases/tags/$RELEASE_TAG"
  elif [[ "$CHANNEL" == "go-beta" ]]; then
    api_url="https://api.github.com/repos/$REPO/releases"
    require_go_marker=1
  else
    api_url="https://api.github.com/repos/$REPO/releases/latest"
  fi

  if [[ "$INSTALLER_FETCH_WITH_CHANNEL" -eq 1 ]]; then
    echo "Fetching $CHANNEL release metadata from GitHub ($REPO)..."
  else
    echo "Fetching release metadata from GitHub ($REPO)..."
  fi

  local rel_json parsed_assets asset_url="" sums_url="" asset_name=""
  rel_json="$(curl -fsSL "$api_url")"
  parsed_assets="$(parse_release_assets "$ASSET_SUFFIX" "$require_go_marker" <<< "$rel_json" || true)"
  read -r asset_url sums_url asset_name HAS_GO_MARKER <<< "$parsed_assets"

  if [[ -z "${asset_url:-}" ]]; then
    if [[ "$require_go_marker" -eq 1 ]]; then
      echo "error: could not find a $INSTALLER_MISSING_GO_RELEASE_LABEL containing $GO_RELEASE_MARKER and an asset ending in $ASSET_SUFFIX ($INSTALLER_MISSING_GO_RELEASE_HINT)" >&2
    else
      echo "error: could not find release asset ending in $ASSET_SUFFIX" >&2
    fi
    exit 1
  fi
  if [[ -z "${sums_url:-}" || "${sums_url:-}" == "-" ]]; then
    echo "error: release is missing SHA256SUMS.txt; refusing to install unverified archive" >&2
    exit 1
  fi

  echo "Downloading $asset_name..."
  curl -fsSL "$asset_url" -o "$TMP_DIR/$asset_name"
  curl -fsSL "$sums_url" -o "$TMP_DIR/SHA256SUMS.txt"

  local expected actual
  expected="$(lookup_sha256_entry "$TMP_DIR/SHA256SUMS.txt" "$asset_name" || true)"
  if [[ -z "$expected" ]]; then
    echo "error: SHA256SUMS.txt does not contain an entry for $asset_name" >&2
    exit 1
  fi
  if [[ ! "$expected" =~ ^[0-9a-f]{64}$ ]]; then
    echo "error: invalid SHA-256 digest for $asset_name in SHA256SUMS.txt" >&2
    exit 1
  fi
  if ! actual="$(sha256_file "$TMP_DIR/$asset_name")" || [[ ! "$actual" =~ ^[0-9a-f]{64}$ ]]; then
    echo "error: failed to compute SHA-256 digest for $asset_name" >&2
    exit 1
  fi
  if [[ "$expected" != "$actual" ]]; then
    echo "error: SHA-256 verification failed for $asset_name (expected $expected, got $actual)" >&2
    exit 1
  fi
  echo "SHA-256 verified."

  tar -xJf "$TMP_DIR/$asset_name" -C "$TMP_DIR"
  SOURCE_BIN="$(find "$TMP_DIR" -maxdepth 2 -type f -name 'AirBridge-*' ! -name '*.tar.xz' ! -name '*.zip' | head -n 1)"
  if [[ -z "$SOURCE_BIN" ]]; then
    echo "error: extracted archive did not contain an AirBridge binary" >&2
    exit 1
  fi
}

probe_is_go_binary() {
  local candidate="$1"
  if [[ ! -f "$candidate" ]]; then
    return 1
  fi
  if command -v grep >/dev/null 2>&1 && LC_ALL=C grep -aq 'NODE_SEA_BLOB' "$candidate" 2>/dev/null; then
    return 1
  fi

  local probe_tmp=""
  local work_dir="${TMP_DIR:-}"
  if [[ -z "$work_dir" || ! -d "$work_dir" ]]; then
    probe_tmp="$(mktemp -d)"
    work_dir="$probe_tmp"
  fi

  local exec_path="$candidate"
  if [[ ! -x "$exec_path" ]]; then
    exec_path="$(mktemp "$work_dir/probe-bin.XXXXXX")"
    cp "$candidate" "$exec_path"
    chmod 755 "$exec_path"
  fi

  local probe_home="$work_dir/probe-home"
  mkdir -p "$probe_home"

  local help_out=""
  local probe_status=0
  if command -v timeout >/dev/null 2>&1; then
    help_out="$(HOME="$probe_home" XDG_CACHE_HOME="$probe_home" AIRBRIDGE_DATA_DIR="$probe_home" AIRBRIDGE_UPLOADS_DIR="$probe_home" AUTO_OPEN=false AIRBRIDGE_NO_TRAY=1 timeout 5 "$exec_path" install --help 2>&1)" || probe_status=$?
  else
    help_out="$(HOME="$probe_home" XDG_CACHE_HOME="$probe_home" AIRBRIDGE_DATA_DIR="$probe_home" AIRBRIDGE_UPLOADS_DIR="$probe_home" AUTO_OPEN=false AIRBRIDGE_NO_TRAY=1 "$exec_path" install --help 2>&1)" || probe_status=$?
  fi

  if [[ -n "$probe_tmp" && -d "$probe_tmp" ]]; then
    rm -rf "$probe_tmp"
  fi

  if [[ "$probe_status" -eq 0 && "$help_out" == *"-bin-path"* && "$help_out" == *"-no-autostart"* ]]; then
    return 0
  fi
  return 1
}

cleanup_legacy_installation() {
  local recorded_engine=""
  if [[ -f "$ENGINE_MARKER_FILE" ]]; then
    recorded_engine="$(cat "$ENGINE_MARKER_FILE" 2>/dev/null || true)"
  fi

  if is_legacy_go_binary "$recorded_engine"; then
    echo "Detected legacy Pure-Go server binary at $LEGACY_BIN_PATH; cleaning up old binary and services..."
    if [[ -x "$LEGACY_BIN_PATH" ]]; then
      uninstall_go_binary "$LEGACY_BIN_PATH" 0
    fi
    rm -f "$LEGACY_BIN_PATH"
  elif is_legacy_node_sea_binary "$recorded_engine"; then
    echo "Removing legacy standalone server binary at $LEGACY_BIN_PATH..."
    rm -f "$LEGACY_BIN_PATH"
  fi
}

cleanup_prior_go_installation() {
  local recorded_engine=""
  if [[ -f "$ENGINE_MARKER_FILE" ]]; then
    recorded_engine="$(cat "$ENGINE_MARKER_FILE" 2>/dev/null || true)"
  fi
  if [[ ! -x "$BIN_PATH" ]]; then
    return 0
  fi

  local prior_is_go=0
  if [[ "$recorded_engine" == "go" ]]; then
    prior_is_go=1
  elif [[ "$recorded_engine" != "node-sea" ]] && probe_is_go_binary "$BIN_PATH"; then
    prior_is_go=1
  fi

  if [[ "$prior_is_go" -eq 1 ]]; then
    echo "Detected existing Pure-Go installation; removing Go login services and app bundle before switching to $CHANNEL..."
    uninstall_go_binary "$BIN_PATH" 1
  fi
}

stage_installed_binaries() {
  # Atomically stage and replace the binary so active Linux services never hit ETXTBSY.
  mkdir -p "$INSTALL_DIR" "$DATA_DIR" "$UPLOADS_DIR"
  STAGED_BIN="$(mktemp "$INSTALL_DIR/.airbridge-server.XXXXXX")"
  cp "$SOURCE_BIN" "$STAGED_BIN"
  chmod 755 "$STAGED_BIN"
  mv -f "$STAGED_BIN" "$BIN_PATH"
  STAGED_BIN=""

  local tray_src tray_dst
  tray_src="$(dirname "$SOURCE_BIN")/airbridge-tray"
  if [[ -f "$tray_src" ]]; then
    tray_dst="$INSTALL_DIR/airbridge-tray"
    STAGED_TRAY="$(mktemp "$INSTALL_DIR/.airbridge-tray.XXXXXX")"
    cp "$tray_src" "$STAGED_TRAY"
    chmod 755 "$STAGED_TRAY"
    mv -f "$STAGED_TRAY" "$tray_dst"
    STAGED_TRAY=""
    if [[ "$OS_LABEL" == "macos" ]]; then
      xattr -d com.apple.quarantine "$tray_dst" 2>/dev/null || true
      if command -v codesign >/dev/null 2>&1; then
        codesign --force --sign - "$tray_dst" >/dev/null 2>&1 || true
      fi
    fi
  fi

  if [[ "$OS_LABEL" == "macos" ]]; then
    xattr -d com.apple.quarantine "$BIN_PATH" 2>/dev/null || true
    if command -v codesign >/dev/null 2>&1; then
      codesign --force --sign - "$BIN_PATH" >/dev/null 2>&1 || true
    fi
  fi
}

resolve_macos_icon() {
  ICON_SRC=""
  if [[ "$OS_LABEL" != "macos" ]]; then
    return 0
  fi

  local script_dir=""
  if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  fi
  if [[ -n "$script_dir" && -f "$script_dir/$INSTALLER_LOCAL_ICON_RELPATH" ]]; then
    ICON_SRC="$script_dir/$INSTALLER_LOCAL_ICON_RELPATH"
    return 0
  fi

  local extracted_icon
  extracted_icon="$(find "$TMP_DIR" -maxdepth 3 -type f -name 'AirBridge.icns' 2>/dev/null | head -n 1 || true)"
  if [[ -n "$extracted_icon" && -s "$extracted_icon" ]]; then
    ICON_SRC="$extracted_icon"
  elif command -v curl >/dev/null 2>&1; then
    local icon_download="$TMP_DIR/AirBridge.icns"
    local icon_ref="${RELEASE_TAG:-main}"
    if [[ -n "${AIRBRIDGE_ICON_URL:-}" ]]; then
      if curl -fsSL "$AIRBRIDGE_ICON_URL" -o "$icon_download" 2>/dev/null && [[ -s "$icon_download" ]]; then
        ICON_SRC="$icon_download"
      fi
    else
      if curl -fsSL "https://raw.githubusercontent.com/$REPO/$icon_ref/AirBridge.app/Contents/Resources/AirBridge.icns" -o "$icon_download" 2>/dev/null && [[ -s "$icon_download" ]]; then
        ICON_SRC="$icon_download"
      elif [[ "$icon_ref" != "main" ]] && curl -fsSL "https://raw.githubusercontent.com/$REPO/main/AirBridge.app/Contents/Resources/AirBridge.icns" -o "$icon_download" 2>/dev/null && [[ -s "$icon_download" ]]; then
        ICON_SRC="$icon_download"
      fi
    fi
  fi
}

finalize_install() {
  if [[ "$IS_GO_RELEASE" -eq 0 ]]; then
    printf 'node-sea\n' > "$ENGINE_MARKER_FILE"
    echo "Installed AirBridge ($CHANNEL) to $BIN_PATH"
    if [[ "$OS_LABEL" == "macos" ]]; then
      echo "Cleared macOS quarantine and applied ad-hoc signature."
    fi
    if [[ "$ENABLE_AUTOSTART" -eq 1 ]]; then
      echo "Note: --autostart is only supported for Pure-Go builds (--channel go-beta --autostart) or ./install-service.sh from a source checkout. No login service was registered."
    else
      echo "Login autostart: disabled (not registered)."
    fi
    case ":${PATH:-}:" in
      *":$INSTALL_DIR:"*)
        echo "Start AirBridge with: airbridge-server"
        ;;
      *)
        echo "Start AirBridge with: $BIN_PATH"
        echo "Tip: add $INSTALL_DIR to your PATH to run 'airbridge-server' from any terminal."
        ;;
    esac
    exit 0
  fi

  printf 'go\n' > "$ENGINE_MARKER_FILE"
  resolve_macos_icon

  local uninstall_cmd uninstall_ref
  if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    uninstall_cmd="$0 --uninstall"
  else
    uninstall_ref="${RELEASE_TAG:-v1.2.0}"
    uninstall_cmd="curl -fsSL https://raw.githubusercontent.com/$REPO/$uninstall_ref/$INSTALLER_UNINSTALL_SCRIPT_PATH | bash -s -- --uninstall"
  fi

  if [[ "$INSTALLER_ALLOW_CHANNEL_FLAG" -eq 1 ]]; then
    if [[ "$ENABLE_AUTOSTART" -eq 1 ]]; then
      echo "Configuring Pure-Go AirBridge ($CHANNEL) with login autostart enabled..."
    else
      echo "Configuring Pure-Go AirBridge ($CHANNEL) with login autostart disabled..."
    fi
  fi

  local install_args=(
    install
    --port "$PORT"
    --https-port "$HTTPS_PORT"
    --data-dir "$DATA_DIR"
    --uploads-dir "$UPLOADS_DIR"
    --bin-path "$BIN_PATH"
    --uninstall-cmd "$uninstall_cmd"
  )
  if [[ "$OS_LABEL" == "macos" ]]; then
    install_args+=(--app-dir "$APP_BASE_DIR" --app-name "$APP_NAME")
    if [[ -n "$ICON_SRC" && -s "$ICON_SRC" ]]; then
      install_args+=(--icon "$ICON_SRC")
    fi
  fi
  if [[ "$ENABLE_AUTOSTART" -eq 0 ]]; then
    install_args+=(--no-autostart)
  fi
  if [[ "$OPEN_BROWSER" -eq 0 ]]; then
    install_args+=(--no-open)
  fi

  "$BIN_PATH" "${install_args[@]}"
}

run_installer_main() {
  parse_installer_args "$@"
  validate_installer_options
  detect_platform

  if [[ "$DO_UNINSTALL" -eq 1 ]]; then
    uninstall_airbridge
    exit 0
  fi

  TMP_DIR="$(mktemp -d)"
  trap cleanup EXIT

  SOURCE_BIN=""
  HAS_GO_MARKER=0
  if [[ -n "$FROM_BIN" ]]; then
    if [[ ! -f "$FROM_BIN" ]]; then
      echo "error: binary not found: $FROM_BIN" >&2
      exit 1
    fi
    SOURCE_BIN="$FROM_BIN"
    echo "Installing from local binary: $FROM_BIN"
  else
    download_and_verify_release
  fi

  IS_GO_RELEASE=0
  if [[ "$CHANNEL" == "go-beta" || "${HAS_GO_MARKER:-0}" == "1" ]]; then
    IS_GO_RELEASE=1
  elif [[ -n "$FROM_BIN" && "$CHANNEL_EXPLICIT" -eq 0 ]]; then
    if probe_is_go_binary "$SOURCE_BIN"; then
      IS_GO_RELEASE=1
    fi
  fi

  cleanup_legacy_installation

  if [[ "$IS_GO_RELEASE" -eq 0 ]]; then
    cleanup_prior_go_installation
  fi

  stage_installed_binaries
  finalize_install
}

run_installer_main "$@"
