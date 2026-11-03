#!/usr/bin/env bash
# Sign the current manifest version as an unlisted (self-distributed) Firefox
# add-on and publish it under mock-portal/firefox/, served at
# https://bookportal.jstarr.me/firefox/ (updates.json is the gecko update_url).
# Bump "version" in manifest.json first; AMO refuses a version twice.
# AMO API credentials come from Bitwarden item "Mozilla" (hidden fields
# addon-api-jwt-issuer / addon-api-jwt-secret); needs an unlocked vault.
# Afterwards: commit mock-portal/firefox/, push, and run deploy/deploy.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
ID=$(jq -r .browser_specific_settings.gecko.id manifest.json)
VER=$(jq -r .version manifest.json)
OUT=mock-portal/firefox
XPI="ibp-book-portal-scanner-$VER.xpi"
[[ -e $OUT/$XPI ]] && { echo "error: $XPI already signed; bump the version" >&2; exit 1; }

BW_SESSION=$(bw-session)
export BW_SESSION
item=$(timeout 60 bw get item 63a65996-c3fa-4d4d-adfb-b1fd014b3a81)  # "Mozilla"
WEB_EXT_API_KEY=$(jq -re '.fields[] | select(.name=="addon-api-jwt-issuer") | .value' <<<"$item")
WEB_EXT_API_SECRET=$(jq -re '.fields[] | select(.name=="addon-api-jwt-secret") | .value' <<<"$item")
unset item
export WEB_EXT_API_KEY WEB_EXT_API_SECRET

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
npx -y web-ext@8 sign --channel unlisted --source-dir . --artifacts-dir "$tmp"
signed=$(ls "$tmp"/*.xpi)
cp "$signed" "$OUT/$XPI"
cp "$OUT/$XPI" "$OUT/latest.xpi"

# updates.json lists every signed version (Firefox picks the newest).
python3 - "$OUT" "$ID" <<'PY'
import json, pathlib, re, sys, hashlib
out, addon_id = pathlib.Path(sys.argv[1]), sys.argv[2]
updates = []
for x in sorted(out.glob("ibp-book-portal-scanner-*.xpi")):
    ver = re.search(r"-(\d[\d.]*)\.xpi$", x.name).group(1)
    updates.append({
        "version": ver,
        "update_link": f"https://bookportal.jstarr.me/firefox/{x.name}",
        "update_hash": "sha256:" + hashlib.sha256(x.read_bytes()).hexdigest(),
    })
(out / "updates.json").write_text(json.dumps({"addons": {addon_id: {"updates": updates}}}, indent=2) + "\n")
PY
echo "signed $XPI -> $OUT/ (commit it, push, then deploy/deploy.sh)"
