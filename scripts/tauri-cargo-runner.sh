#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IDENTITY="${DRUMS_CODESIGN_IDENTITY:-Drums Local Code Signing}"

cargo "$@"

if [[ "$(uname -s)" == "Darwin" && "${1:-}" == "build" ]]; then
  if security find-identity -v -p codesigning 2>/dev/null | grep -q "\"${IDENTITY}\""; then
    PROFILE="debug"
    for arg in "$@"; do
      if [[ "${arg}" == "--release" ]]; then
        PROFILE="release"
        break
      fi
    done
    BIN_PATH="${REPO_ROOT}/target/${PROFILE}/drums-desktop"
    if [[ -f "${BIN_PATH}" ]]; then
      echo "Signing ${BIN_PATH} with '${IDENTITY}' (ch.joekearney.drums)..."
      codesign --force --sign "${IDENTITY}" --identifier "ch.joekearney.drums" "${BIN_PATH}"
    fi
  fi
fi
