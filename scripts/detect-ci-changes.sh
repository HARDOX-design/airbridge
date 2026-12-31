#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage: detect-ci-changes.sh --output-key <key> --push-mode <diff|always-true> [--label <label>] -- <glob> [<glob> ...]
EOF
}

output_key=""
push_mode=""
label="relevant"
patterns=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    --output-key)
      if [ "$#" -lt 2 ]; then
        echo "error: --output-key requires a value" >&2
        usage
        exit 2
      fi
      output_key="$2"
      shift 2
      ;;
    --push-mode)
      if [ "$#" -lt 2 ]; then
        echo "error: --push-mode requires a value" >&2
        usage
        exit 2
      fi
      push_mode="$2"
      shift 2
      ;;
    --label)
      if [ "$#" -lt 2 ]; then
        echo "error: --label requires a value" >&2
        usage
        exit 2
      fi
      label="$2"
      shift 2
      ;;
    --)
      shift
      patterns=("$@")
      break
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage
      exit 2
      ;;
  esac
done

if [ -z "$output_key" ]; then
  echo "error: --output-key is required" >&2
  usage
  exit 2
fi

if [ "$push_mode" != "diff" ] && [ "$push_mode" != "always-true" ]; then
  echo "error: --push-mode must be 'diff' or 'always-true'" >&2
  usage
  exit 2
fi

if [ "${#patterns[@]}" -eq 0 ]; then
  echo "error: at least one path glob pattern is required after --" >&2
  usage
  exit 2
fi

if [ -z "${GITHUB_OUTPUT:-}" ]; then
  echo "error: GITHUB_OUTPUT environment variable is required" >&2
  exit 2
fi

EVENT_NAME="${EVENT_NAME:-}"
BASE_SHA="${BASE_SHA:-}"
BEFORE_SHA="${BEFORE_SHA:-}"
ZERO_SHA="0000000000000000000000000000000000000000"

if [ "$EVENT_NAME" = "push" ]; then
  if [ "$push_mode" = "always-true" ]; then
    echo "Push event detected; enabling ${label} checks."
    printf '%s=true\n' "$output_key" >> "$GITHUB_OUTPUT"
    exit 0
  fi
  DIFF_BASE="$BEFORE_SHA"
else
  DIFF_BASE="$BASE_SHA"
fi

if [ -z "$DIFF_BASE" ] || [ "$DIFF_BASE" = "$ZERO_SHA" ] || ! git cat-file -e "${DIFF_BASE}^{commit}" 2>/dev/null; then
  echo "Base commit unavailable; enabling ${label} checks."
  printf '%s=true\n' "$output_key" >> "$GITHUB_OUTPUT"
  exit 0
fi

CHANGED_FILES="$(git diff --name-only "$DIFF_BASE" HEAD)"
changed=false

while IFS= read -r file; do
  [ -z "$file" ] && continue
  for pattern in "${patterns[@]}"; do
    # Intentional unquoted right-hand side so bash matches caller-supplied glob patterns like case.
    # shellcheck disable=SC2053
    if [[ "$file" == $pattern ]]; then
      echo "Matched ${label} path: ${file}"
      changed=true
      break 2
    fi
  done
done <<< "$CHANGED_FILES"

printf '%s=%s\n' "$output_key" "$changed" >> "$GITHUB_OUTPUT"
