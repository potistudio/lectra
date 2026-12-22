#!/bin/bash
# Import the self-signed code signing certificate into a temporary keychain and tell Tauri to use it.
# Every release must be signed with the same certificate: macOS ties granted permissions
# (Accessibility, Screen Recording, ...) to it. Without the secrets this fails instead of falling
# back to an ad-hoc signature.
set -euo pipefail
: "${MACOS_CERTIFICATE:?secret is not set}" "${MACOS_CERTIFICATE_PASSWORD:?secret is not set}"

keychain="$RUNNER_TEMP/signing.keychain-db"
p12="$RUNNER_TEMP/signing.p12"
trap 'rm -f "$p12"' EXIT
password="$(openssl rand -hex 24)"
printf '%s' "$MACOS_CERTIFICATE" | base64 --decode > "$p12"

security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$password" "$keychain"
security import "$p12" -k "$keychain" -P "$MACOS_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" > /dev/null
# codesign only finds the key in a keychain on the search list.
security list-keychains -d user -s "$keychain" login.keychain-db

# The certificate is not trusted by the system, so select it by hash.
identity="$(security find-identity -p codesigning "$keychain" | awk '/^ *1\)/ { print $2; exit }')"
[ -n "$identity" ] || { echo "no signing identity in the certificate" >&2; exit 1; }
echo "APPLE_SIGNING_IDENTITY=$identity" >> "$GITHUB_ENV"
