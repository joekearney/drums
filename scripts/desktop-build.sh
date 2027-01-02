#!/usr/bin/env bash
set -euo pipefail

IDENTITY="${DRUMS_CODESIGN_IDENTITY:-Drums Local Code Signing}"
if [[ "$(uname -s)" == "Darwin" && -z "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  if security find-identity -v -p codesigning 2>/dev/null | grep -q "\"${IDENTITY}\""; then
    export APPLE_SIGNING_IDENTITY="${IDENTITY}"
    echo "Using macOS code signing identity: ${APPLE_SIGNING_IDENTITY}"
  fi
fi

exec npx tauri build "$@"
