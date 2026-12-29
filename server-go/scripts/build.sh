#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$GO_DIR/.." && pwd)"

VERSION="${VERSION:-1.2.0}"
PUBLIC_SRC="${PUBLIC_SRC:-$REPO_ROOT/server/public}"
OUT_DIR="${OUT_DIR:-$GO_DIR/dist}"
STAGE_DIR="$GO_DIR/internal/embedui/web"
TARGET_SCRIPT="$SCRIPT_DIR/build-target.sh"

if [[ ! -f "$PUBLIC_SRC/index.html" ]]; then
  echo "error: missing built frontend at $PUBLIC_SRC/index.html (set PUBLIC_SRC=/path/to/public)" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$STAGE_DIR" "$WORK_DIR"
}
trap cleanup EXIT

rm -rf "$STAGE_DIR" "$OUT_DIR"
mkdir -p "$STAGE_DIR" "$OUT_DIR"
cp -R "$PUBLIC_SRC"/. "$STAGE_DIR"/

TARGETS=()
while IFS= read -r target; do
  TARGETS+=("$target")
done < <("$TARGET_SCRIPT" list-targets)

for target in "${TARGETS[@]}"; do
  "$TARGET_SCRIPT" compile \
    --target "$target" \
    --version "$VERSION" \
    --work-dir "$WORK_DIR" \
    --skip-stage
  "$TARGET_SCRIPT" package \
    --target "$target" \
    --version "$VERSION" \
    --work-dir "$WORK_DIR" \
    --out-dir "$OUT_DIR"
  rm -rf "${WORK_DIR:?}"/*
done

(
  cd "$OUT_DIR"
  LC_ALL=C sort -k2 SHA256SUMS-*.txt > SHA256SUMS.tmp
  rm -f SHA256SUMS-*.txt
  mv SHA256SUMS.tmp SHA256SUMS.txt
)

escaped_version="${VERSION//\\/\\\\}"
escaped_version="${escaped_version//\"/\\\"}"
printf '{\n  "engine": "go",\n  "version": "%s"\n}\n' "$escaped_version" > "$OUT_DIR/airbridge-go-release.json"
echo "Done. Artifacts written to $OUT_DIR"
