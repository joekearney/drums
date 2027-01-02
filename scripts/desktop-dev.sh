#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec npx tauri dev --runner "${REPO_ROOT}/scripts/tauri-cargo-runner.sh" "$@"
