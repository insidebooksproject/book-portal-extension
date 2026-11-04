#!/usr/bin/env bash
# Copy the extension's files into a staging directory ($1) with keys.json from
# Bitwarden. Used by sign-firefox.sh and build-chrome.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
dest=$1
cp background.js content.js content.css scan.js options.html options.js managed_schema.json manifest.json "$dest"/
cp -r icons "$dest"/
deploy/write-keys.sh "$dest" >/dev/null
