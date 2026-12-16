#!/bin/bash
set -euo pipefail

AIRBRIDGE_EXTENSION_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
AIRBRIDGE_INSTALLER="$AIRBRIDGE_EXTENSION_DIR/../native-host/install.cjs"
AIRBRIDGE_NODE_BIN="$(command -v node || true)"

if [[ -z "$AIRBRIDGE_NODE_BIN" ]]; then
  for AIRBRIDGE_CANDIDATE in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -x "$AIRBRIDGE_CANDIDATE" ]]; then
      AIRBRIDGE_NODE_BIN="$AIRBRIDGE_CANDIDATE"
      break
    fi
  done
fi

if [[ -z "$AIRBRIDGE_NODE_BIN" ]]; then
  echo "Node.js is required to install the AirBridge host helper. Install it from https://nodejs.org and run this file again." >&2
  exit 1
fi

exec "$AIRBRIDGE_NODE_BIN" "$AIRBRIDGE_INSTALLER" "${1:-}"
