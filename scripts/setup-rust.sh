#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOOLS_DIR="${REPO_ROOT}/.tools"
RUST_DIR="${TOOLS_DIR}/rust"
export RUSTUP_HOME="${RUST_DIR}/rustup"
export CARGO_HOME="${RUST_DIR}/cargo"

if [[ -x "${CARGO_HOME}/bin/rustc" && -x "${CARGO_HOME}/bin/cargo" ]]; then
  echo "Project-local Rust toolchain already installed at ${RUST_DIR}."
  echo "rustc: $("${CARGO_HOME}/bin/rustc" --version)"
  echo "cargo: $("${CARGO_HOME}/bin/cargo" --version)"
  exit 0
fi

mkdir -p "${RUSTUP_HOME}" "${CARGO_HOME}"

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

RUSTUP_INIT="${TMP_DIR}/rustup-init.sh"
echo "Downloading rustup-init.sh..."
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs -o "${RUSTUP_INIT}"

echo "Installing Rust stable toolchain into ${RUST_DIR} (no global changes)..."
sh "${RUSTUP_INIT}" -y --no-modify-path --profile minimal --default-toolchain stable

echo "Installed project-local Rust toolchain:"
echo "  rustc: $("${CARGO_HOME}/bin/rustc" --version)"
echo "  cargo: $("${CARGO_HOME}/bin/cargo" --version)"
