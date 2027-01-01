#!/usr/bin/env bash
set -euo pipefail

NODE_VERSION="v26.15.1"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOOLS_DIR="${REPO_ROOT}/.tools"
NODE_DIR="${TOOLS_DIR}/node"

if [[ -x "${NODE_DIR}/bin/node" ]]; then
  INSTALLED="$("${NODE_DIR}/bin/node" -v)"
  if [[ "${INSTALLED}" == "${NODE_VERSION}" ]]; then
    echo "Project-local Node.js ${NODE_VERSION} already installed at ${NODE_DIR}."
    echo "node: ${INSTALLED}, npm: $(PATH="${NODE_DIR}/bin:${PATH}" "${NODE_DIR}/bin/npm" -v)"
    exit 0
  fi
  echo "Replacing existing Node.js ${INSTALLED} with ${NODE_VERSION}..."
  rm -rf "${NODE_DIR}"
fi

UNAME_S="$(uname -s)"
UNAME_M="$(uname -m)"

case "${UNAME_S}" in
  Darwin) OS="darwin" ;;
  Linux)  OS="linux" ;;
  *)
    echo "Unsupported OS: ${UNAME_S}" >&2
    exit 1
    ;;
esac

case "${UNAME_M}" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64)        ARCH="x64" ;;
  *)
    echo "Unsupported architecture: ${UNAME_M}" >&2
    exit 1
    ;;
esac

TARBALL="node-${NODE_VERSION}-${OS}-${ARCH}.tar.gz"
BASE_URL="https://nodejs.org/dist/${NODE_VERSION}"

mkdir -p "${TOOLS_DIR}"
TMP_TAR="${TOOLS_DIR}/${TARBALL}"
TMP_SUMS="${TOOLS_DIR}/SHASUMS256.txt"

cleanup() {
  rm -f "${TMP_TAR}" "${TMP_SUMS}"
}
trap cleanup EXIT

echo "Downloading ${BASE_URL}/${TARBALL}..."
curl -fsSL "${BASE_URL}/${TARBALL}" -o "${TMP_TAR}"
curl -fsSL "${BASE_URL}/SHASUMS256.txt" -o "${TMP_SUMS}"

EXPECTED_SUM="$(grep "  ${TARBALL}$" "${TMP_SUMS}" | awk '{print $1}')"
if [[ -z "${EXPECTED_SUM}" ]]; then
  echo "Could not find SHA-256 checksum for ${TARBALL} in SHASUMS256.txt" >&2
  exit 1
fi

if command -v shasum >/dev/null 2>&1; then
  ACTUAL_SUM="$(shasum -a 256 "${TMP_TAR}" | awk '{print $1}')"
elif command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SUM="$(sha256sum "${TMP_TAR}" | awk '{print $1}')"
else
  echo "Neither shasum nor sha256sum is available to verify download integrity." >&2
  exit 1
fi

if [[ "${ACTUAL_SUM}" != "${EXPECTED_SUM}" ]]; then
  echo "SHA-256 mismatch for ${TARBALL}!" >&2
  echo "  expected: ${EXPECTED_SUM}" >&2
  echo "  actual:   ${ACTUAL_SUM}" >&2
  exit 1
fi

echo "SHA-256 verified. Extracting to ${NODE_DIR}..."
mkdir -p "${NODE_DIR}"
tar -xzf "${TMP_TAR}" -C "${NODE_DIR}" --strip-components=1

echo "Installed project-local Node.js:"
echo "  node: $("${NODE_DIR}/bin/node" -v)"
echo "  npm:  $(PATH="${NODE_DIR}/bin:${PATH}" "${NODE_DIR}/bin/npm" -v)"
