#!/usr/bin/env bash
# Sign the current manifest version as an unlisted (self-distributed) Firefox
# add-on, with the API keys from Bitwarden built in, and publish it to the
# beelink, where https://bookportal.jstarr.me/firefox/ serves it
# (updates.json is the manifest's gecko update_url).
#
# Signed files contain the keys, so they are kept out of git: the local copy
# lives in web-ext-artifacts/firefox/ (gitignored) and is rsynced to
# jstarr-beelink:/opt/mediaserver/bookportal/firefox/ (mounted into the
# container). Bump "version" in manifest.json first; AMO refuses a version twice.
# AMO API credentials: Bitwarden item "Mozilla". Needs an unlocked vault.
set -euo pipefail
cd "$(dirname "$0")/.."
HOST=${HOST:-jstarr-beelink}
REMOTE=/opt/mediaserver/bookportal/firefox
ID=$(jq -r .browser_specific_settings.gecko.id manifest.json)
VER=$(jq -r .version manifest.json)
OUT=web-ext-artifacts/firefox
XPI="ibp-book-portal-scanner-$VER.xpi"
mkdir -p "$OUT"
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
mkdir "$tmp/src" "$tmp/out"
deploy/stage.sh "$tmp/src"
# --no-config-discovery: the repo's web-ext-config.mjs ignores keys.json, which
# is exactly what this staged copy must include.
npx -y web-ext@8 sign --no-config-discovery --channel unlisted --source-dir "$tmp/src" --artifacts-dir "$tmp/out"
cp "$tmp"/out/*.xpi "$OUT/$XPI"
cp "$OUT/$XPI" "$OUT/latest.xpi"

# updates.json lists every signed version (Firefox picks the newest).
python3 - "$OUT" "$ID" <<'PY'
import json, pathlib, re, sys, hashlib
out, addon_id = pathlib.Path(sys.argv[1]), sys.argv[2]
key = lambda p: tuple(int(n) for n in re.search(r"-(\d[\d.]*)\.xpi$", p.name).group(1).split("."))
updates = []
for x in sorted(out.glob("ibp-book-portal-scanner-*.xpi"), key=key):
    ver = ".".join(map(str, key(x)))
    updates.append({
        "version": ver,
        "update_link": f"https://bookportal.jstarr.me/firefox/{x.name}",
        "update_hash": "sha256:" + hashlib.sha256(x.read_bytes()).hexdigest(),
    })
(out / "updates.json").write_text(json.dumps({"addons": {addon_id: {"updates": updates}}}, indent=2) + "\n")
PY

ssh "$HOST" mkdir -p "$REMOTE"
rsync -a --chmod=F644,D755 "$OUT"/ "$HOST:$REMOTE/"
echo "signed and published $XPI to $HOST:$REMOTE"
