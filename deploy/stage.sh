#!/usr/bin/env bash
# Copy the extension's files into a staging directory ($1). Used by
# sign-firefox.sh and build-chrome.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
dest=$1
cp background.js content.js content.css scan.js portal.js batch-core.js batch.js options.html options.js manifest.json "$dest"/
cp -r icons "$dest"/
