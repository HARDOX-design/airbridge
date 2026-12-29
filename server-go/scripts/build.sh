#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$GO_DIR/.." && pwd)"

VERSION="${VERSION:-1.2.0}"
PUBLIC_SRC="${PUBLIC_SRC:-$REPO_ROOT/server/public}"
OUT_DIR="${OUT_DIR:-$GO_DIR/dist}"
STAGE_DIR="$GO_DIR/internal/embedui/web"
LDFLAGS="-s -w -X github.com/ursishant/airbridge/server-go/internal/config.Version=$VERSION"

if [[ ! -f "$PUBLIC_SRC/index.html" ]]; then
  echo "error: missing built frontend at $PUBLIC_SRC/index.html (set PUBLIC_SRC=/path/to/public)" >&2
  exit 1
fi

cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

rm -rf "$STAGE_DIR" "$OUT_DIR"
mkdir -p "$STAGE_DIR" "$OUT_DIR"
cp -R "$PUBLIC_SRC"/. "$STAGE_DIR"/

TARGETS=(
  "darwin arm64 macos-arm64 tar.xz AirBridge-macos-arm64"
  "darwin amd64 macos-x64 tar.xz AirBridge-macos-x64"
  "linux arm64 linux-arm64 tar.xz AirBridge-linux-arm64"
  "linux amd64 linux-x64 tar.xz AirBridge-linux-x64"
  "windows amd64 windows-x64 zip AirBridge-windows-x64.exe"
)

cd "$GO_DIR"
for entry in "${TARGETS[@]}"; do
  read -r goos goarch label fmt bin_name <<< "$entry"
  stage_bin="$OUT_DIR/$bin_name"
  archive="AirBridge-v${VERSION}-${label}.${fmt}"
  echo "Building $archive ($goos/$goarch)..."
  CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
    go build -tags embed_ui -trimpath -ldflags="$LDFLAGS" -o "$stage_bin" ./cmd/airbridge
  raw_bytes=$(wc -c < "$stage_bin" | tr -d ' ')
  if [[ "$fmt" == "tar.xz" ]]; then
    XZ_OPT=-9 tar -C "$OUT_DIR" -cJf "$OUT_DIR/$archive" "$bin_name"
  else
    (cd "$OUT_DIR" && zip -9 -q "$archive" "$bin_name")
  fi
  rm -f "$stage_bin"
  comp_bytes=$(wc -c < "$OUT_DIR/$archive" | tr -d ' ')
  echo "  raw=${raw_bytes}B  compressed=${comp_bytes}B  archive=$archive"
done

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$OUT_DIR" && sha256sum AirBridge-v* | LC_ALL=C sort -k2 > SHA256SUMS.txt)
else
  (cd "$OUT_DIR" && shasum -a 256 AirBridge-v* | LC_ALL=C sort -k2 > SHA256SUMS.txt)
fi

escaped_version="${VERSION//\\/\\\\}"
escaped_version="${escaped_version//\"/\\\"}"
printf '{\n  "engine": "go",\n  "version": "%s"\n}\n' "$escaped_version" > "$OUT_DIR/airbridge-go-release.json"
echo "Done. Artifacts written to $OUT_DIR"
