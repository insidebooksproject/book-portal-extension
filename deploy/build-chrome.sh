#!/usr/bin/env bash
# Build the Chrome Web Store zip: the extension files with the API keys from
# Bitwarden built in (keys.json) and the Firefox-only manifest keys
# (background.scripts, browser_specific_settings) removed. The zip contains the
# keys: keep it out of git (web-ext-artifacts/ is gitignored).
# Output: web-ext-artifacts/ibp-book-portal-scanner-chrome-<version>.zip
set -euo pipefail
cd "$(dirname "$0")/.."
VER=$(jq -r .version manifest.json)
out=web-ext-artifacts/ibp-book-portal-scanner-chrome-$VER.zip
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
deploy/stage.sh "$tmp"
jq 'del(.background.scripts, .browser_specific_settings)' manifest.json > "$tmp/manifest.json"
mkdir -p web-ext-artifacts
rm -f "$out"
(cd "$tmp" && zip -qr - .) > "$out"
echo "$out"
