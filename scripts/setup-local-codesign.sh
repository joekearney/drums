#!/usr/bin/env bash
set -euo pipefail

IDENTITY="${DRUMS_CODESIGN_IDENTITY:-Drums Local Code Signing}"
KEYCHAIN="${HOME}/Library/Keychains/login.keychain-db"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "setup-local-codesign.sh is only needed on macOS." >&2
  exit 0
fi

if security find-identity -v -p codesigning 2>/dev/null | grep -q "\"${IDENTITY}\""; then
  echo "Code signing identity already installed and trusted:"
  security find-identity -v -p codesigning | grep "\"${IDENTITY}\""
  exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

echo "Generating 10-year self-signed code signing certificate '${IDENTITY}'..."
openssl req -x509 -newkey rsa:2048 -days 3650 -nodes \
  -keyout "${TMP_DIR}/dev.key" \
  -out "${TMP_DIR}/dev.crt" \
  -subj "/CN=${IDENTITY}" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=codeSigning"

P12_PASS="$(openssl rand -hex 16)"
if ! openssl pkcs12 -export -legacy \
  -in "${TMP_DIR}/dev.crt" \
  -inkey "${TMP_DIR}/dev.key" \
  -out "${TMP_DIR}/dev.p12" \
  -passout "pass:${P12_PASS}" 2>/dev/null; then
  openssl pkcs12 -export \
    -in "${TMP_DIR}/dev.crt" \
    -inkey "${TMP_DIR}/dev.key" \
    -out "${TMP_DIR}/dev.p12" \
    -passout "pass:${P12_PASS}"
fi

echo "Importing identity into ${KEYCHAIN} (authorizing /usr/bin/codesign)..."
security import "${TMP_DIR}/dev.p12" \
  -k "${KEYCHAIN}" \
  -P "${P12_PASS}" \
  -T /usr/bin/codesign \
  -T /usr/bin/security

echo "Marking certificate trusted for Code Signing (macOS may prompt for Touch ID / password)..."
security add-trusted-cert -p codeSign \
  -k "${KEYCHAIN}" \
  "${TMP_DIR}/dev.crt"

echo "Verified code signing identity:"
security find-identity -v -p codesigning | grep "\"${IDENTITY}\""
