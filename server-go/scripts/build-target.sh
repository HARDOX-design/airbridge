#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$GO_DIR/.." && pwd)"
STAGE_DIR="$GO_DIR/internal/embedui/web"

TARGET_LIST=(
  "macos-arm64"
  "macos-x64"
  "linux-arm64"
  "linux-x64"
  "windows-x64"
)

TARGET_GOOS=""
TARGET_GOARCH=""
TARGET_EXT=""
TARGET_BIN=""

usage() {
  cat <<'EOF'
Usage:
  build-target.sh list-targets
  build-target.sh compile --target <target> [--version <semver>] [--public-src <dir>] [--work-dir <dir>] [--skip-stage]
  build-target.sh package --target <target> [--version <semver>] [--work-dir <dir>] [--out-dir <dir>]

Targets:
  macos-arm64, macos-x64, linux-arm64, linux-x64, windows-x64
EOF
}

resolve_target() {
  local target="$1"
  case "$target" in
    macos-arm64)
      TARGET_GOOS="darwin"
      TARGET_GOARCH="arm64"
      TARGET_EXT="tar.xz"
      TARGET_BIN="AirBridge-macos-arm64"
      ;;
    macos-x64)
      TARGET_GOOS="darwin"
      TARGET_GOARCH="amd64"
      TARGET_EXT="tar.xz"
      TARGET_BIN="AirBridge-macos-x64"
      ;;
    linux-arm64)
      TARGET_GOOS="linux"
      TARGET_GOARCH="arm64"
      TARGET_EXT="tar.xz"
      TARGET_BIN="AirBridge-linux-arm64"
      ;;
    linux-x64)
      TARGET_GOOS="linux"
      TARGET_GOARCH="amd64"
      TARGET_EXT="tar.xz"
      TARGET_BIN="AirBridge-linux-x64"
      ;;
    windows-x64)
      TARGET_GOOS="windows"
      TARGET_GOARCH="amd64"
      TARGET_EXT="zip"
      TARGET_BIN="AirBridge-windows-x64.exe"
      ;;
    *)
      echo "error: unknown target '${target}' (expected one of: ${TARGET_LIST[*]})" >&2
      exit 1
      ;;
  esac
}

require_value() {
  local flag="$1"
  local remaining="$2"
  if [[ "$remaining" -lt 2 ]]; then
    echo "error: missing value for ${flag}" >&2
    exit 1
  fi
}

cmd_list_targets() {
  if [[ $# -ne 0 ]]; then
    echo "error: list-targets does not accept arguments" >&2
    exit 1
  fi
  printf '%s\n' "${TARGET_LIST[@]}"
}

cmd_compile() {
  local target="${TARGET:-}"
  local version="${VERSION:-1.2.0}"
  local public_src="${PUBLIC_SRC:-$REPO_ROOT/server/public}"
  local work_dir="${WORK_DIR:-$GO_DIR/dist}"
  local skip_stage=false

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --target)
        require_value "$1" "$#"
        target="$2"
        shift 2
        ;;
      --version)
        require_value "$1" "$#"
        version="$2"
        shift 2
        ;;
      --public-src)
        require_value "$1" "$#"
        public_src="$2"
        shift 2
        ;;
      --work-dir)
        require_value "$1" "$#"
        work_dir="$2"
        shift 2
        ;;
      --skip-stage)
        skip_stage=true
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "error: unknown option for compile: $1" >&2
        exit 1
        ;;
    esac
  done

  if [[ -z "$target" ]]; then
    echo "error: --target (or TARGET) is required for compile" >&2
    exit 1
  fi
  if [[ -z "$version" ]]; then
    echo "error: --version (or VERSION) must not be empty" >&2
    exit 1
  fi

  resolve_target "$target"

  if [[ "$skip_stage" == "false" ]]; then
    if [[ ! -f "$public_src/index.html" ]]; then
      echo "error: missing built frontend at $public_src/index.html (set PUBLIC_SRC=/path/to/public)" >&2
      exit 1
    fi
    cleanup() {
      rm -rf "$STAGE_DIR"
    }
    trap cleanup EXIT
    rm -rf "$STAGE_DIR"
    mkdir -p "$STAGE_DIR"
    cp -R "$public_src"/. "$STAGE_DIR"/
  else
    if [[ ! -f "$STAGE_DIR/index.html" ]]; then
      echo "error: --skip-stage was set, but staged frontend is missing at $STAGE_DIR/index.html" >&2
      exit 1
    fi
  fi

  mkdir -p "$work_dir"
  local abs_work_dir
  abs_work_dir="$(cd "$work_dir" && pwd)"
  local stage_bin="${abs_work_dir}/${TARGET_BIN}"
  local archive="AirBridge-v${version}-${target}.${TARGET_EXT}"
  local ldflags="-s -w -X github.com/ursishant/airbridge/server-go/internal/config.Version=${version}"

  echo "Building ${archive} (${TARGET_GOOS}/${TARGET_GOARCH})..."
  (
    cd "$GO_DIR"
    CGO_ENABLED=0 GOOS="$TARGET_GOOS" GOARCH="$TARGET_GOARCH" \
      go build -tags embed_ui -trimpath -ldflags="$ldflags" \
      -o "$stage_bin" ./cmd/airbridge
  )
}

cmd_package() {
  local target="${TARGET:-}"
  local version="${VERSION:-1.2.0}"
  local work_dir="${WORK_DIR:-$GO_DIR/dist}"
  local out_dir="${OUT_DIR:-$GO_DIR/dist}"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --target)
        require_value "$1" "$#"
        target="$2"
        shift 2
        ;;
      --version)
        require_value "$1" "$#"
        version="$2"
        shift 2
        ;;
      --work-dir)
        require_value "$1" "$#"
        work_dir="$2"
        shift 2
        ;;
      --out-dir)
        require_value "$1" "$#"
        out_dir="$2"
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "error: unknown option for package: $1" >&2
        exit 1
        ;;
    esac
  done

  if [[ -z "$target" ]]; then
    echo "error: --target (or TARGET) is required for package" >&2
    exit 1
  fi
  if [[ -z "$version" ]]; then
    echo "error: --version (or VERSION) must not be empty" >&2
    exit 1
  fi

  resolve_target "$target"

  if [[ ! -d "$work_dir" ]]; then
    echo "error: work directory does not exist: $work_dir" >&2
    exit 1
  fi
  local abs_work_dir
  abs_work_dir="$(cd "$work_dir" && pwd)"
  local stage_bin="${abs_work_dir}/${TARGET_BIN}"
  if [[ ! -f "$stage_bin" ]]; then
    echo "error: compiled binary not found at $stage_bin" >&2
    exit 1
  fi

  mkdir -p "$out_dir"
  local abs_out_dir
  abs_out_dir="$(cd "$out_dir" && pwd)"
  local archive="AirBridge-v${version}-${target}.${TARGET_EXT}"
  local archive_path="${abs_out_dir}/${archive}"

  rm -f "$archive_path"
  if [[ "$TARGET_EXT" == "tar.xz" ]]; then
    XZ_OPT=-9 tar -C "$abs_work_dir" -cJf "$archive_path" "$TARGET_BIN"
  else
    if command -v zip >/dev/null 2>&1; then
      (cd "$abs_work_dir" && zip -9 -q "$archive_path" "$TARGET_BIN")
    elif command -v 7z >/dev/null 2>&1; then
      (cd "$abs_work_dir" && 7z a -tzip -mx=9 "$archive_path" "$TARGET_BIN" >/dev/null)
    else
      echo "error: neither zip nor 7z is available to package $archive" >&2
      exit 1
    fi
  fi

  (
    cd "$abs_out_dir"
    local hash
    if command -v sha256sum >/dev/null 2>&1; then
      hash="$(sha256sum "$archive" | awk '{print $1}')"
    else
      hash="$(shasum -a 256 "$archive" | awk '{print $1}')"
    fi
    printf '%s  %s\n' "$hash" "$archive" > "SHA256SUMS-${target}.txt"
  )

  local raw_bytes comp_bytes
  raw_bytes="$(wc -c < "$stage_bin" | tr -d '[:space:]')"
  comp_bytes="$(wc -c < "$archive_path" | tr -d '[:space:]')"
  echo "  raw=${raw_bytes}B  compressed=${comp_bytes}B  archive=${archive}"
}

main() {
  if [[ $# -lt 1 ]]; then
    usage >&2
    exit 1
  fi

  local subcommand="$1"
  shift
  case "$subcommand" in
    list-targets)
      cmd_list_targets "$@"
      ;;
    compile)
      cmd_compile "$@"
      ;;
    package)
      cmd_package "$@"
      ;;
    -h|--help)
      usage
      ;;
    *)
      echo "error: unknown subcommand '${subcommand}'" >&2
      usage >&2
      exit 1
      ;;
  esac
}

main "$@"
