#!/usr/bin/env bash
# Sign the current manifest version as an unlisted (self-distributed) Firefox
# add-on and publish it on GitHub Pages, from this repo's gh-pages branch:
# https://insidebooksproject.github.io/book-portal-extension/firefox/
# (updates.json there is the manifest's gecko update_url).
#
# Signed files are kept out of main: the local copy lives in
# web-ext-artifacts/firefox/ (gitignored); the new version, latest.xpi and
# updates.json are committed to gh-pages. Bump "version" in manifest.json
# first: AMO refuses a version twice. If the version is already signed here
# (a publish that failed after signing), it is only published again.
# AMO API credentials: Bitwarden item "Mozilla". Needs an unlocked vault.
#
# Until every install is on 0.7.1 or later, the old host still answers update
# checks: 0.7.0 and earlier ask jstarr-beelink's bookportal.jstarr.me for
# updates.json, so the same files are rsynced there too. Set LEGACY_HOST= to
# skip it, and drop this once no install is older than 0.7.1.
set -euo pipefail
cd "$(dirname "$0")/.."
LEGACY_HOST=${LEGACY_HOST-jstarr-beelink}
LEGACY_DIR=/opt/mediaserver/bookportal/firefox
PAGES_URL=https://insidebooksproject.github.io/book-portal-extension/firefox
ID=$(jq -r .browser_specific_settings.gecko.id manifest.json)
VER=$(jq -r .version manifest.json)
OUT=web-ext-artifacts/firefox
XPI="ibp-book-portal-scanner-$VER.xpi"
mkdir -p "$OUT"

tmp=$(mktemp -d)
cleanup() {
    git worktree remove --force "$tmp/pages" 2>/dev/null || true
    rm -rf "$tmp"
    git worktree prune
}
trap cleanup EXIT

if [[ -e $OUT/$XPI ]]; then
    echo "$XPI is already signed; publishing it again"
else
    BW_SESSION=$(bw-session)
    export BW_SESSION
    item=$(timeout 60 bw get item 63a65996-c3fa-4d4d-adfb-b1fd014b3a81) # "Mozilla"
    WEB_EXT_API_KEY=$(jq -re '.fields[] | select(.name=="addon-api-jwt-issuer") | .value' <<<"$item")
    WEB_EXT_API_SECRET=$(jq -re '.fields[] | select(.name=="addon-api-jwt-secret") | .value' <<<"$item")
    unset item
    export WEB_EXT_API_KEY WEB_EXT_API_SECRET

    mkdir "$tmp/src" "$tmp/out"
    deploy/stage.sh "$tmp/src"
    # --no-config-discovery: the staged copy is already just the extension files.
    npx -y web-ext@8 sign --no-config-discovery --channel unlisted --source-dir "$tmp/src" --artifacts-dir "$tmp/out"
    cp "$tmp"/out/*.xpi "$OUT/$XPI"
fi
cp "$OUT/$XPI" "$OUT/latest.xpi"

# updates.json lists every signed version kept here (Firefox picks the newest).
python3 - "$OUT" "$ID" "$PAGES_URL" <<'PY'
import json, pathlib, re, sys, hashlib
out, addon_id, base = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
key = lambda p: tuple(int(n) for n in re.search(r"-(\d[\d.]*)\.xpi$", p.name).group(1).split("."))
updates = []
for x in sorted(out.glob("ibp-book-portal-scanner-*.xpi"), key=key):
    ver = ".".join(map(str, key(x)))
    updates.append({
        "version": ver,
        "update_link": f"{base}/{x.name}",
        "update_hash": "sha256:" + hashlib.sha256(x.read_bytes()).hexdigest(),
    })
(out / "updates.json").write_text(json.dumps({"addons": {addon_id: {"updates": updates}}}, indent=2) + "\n")
PY

git fetch -q origin gh-pages
git worktree add -q --detach "$tmp/pages" origin/gh-pages
mkdir -p "$tmp/pages/firefox"
cp "$OUT/$XPI" "$OUT/latest.xpi" "$OUT/updates.json" "$tmp/pages/firefox/"
git -C "$tmp/pages" add firefox
if git -C "$tmp/pages" diff --cached --quiet; then
    echo "gh-pages already has $XPI"
else
    git -C "$tmp/pages" commit -q -m "chore: publish firefox build $VER"
    git -C "$tmp/pages" push -q origin HEAD:gh-pages
fi
echo "published $XPI to $PAGES_URL/ (live once the Pages build finishes)"

if [[ -n $LEGACY_HOST ]]; then
    rsync -a --chmod=F644 "$OUT/$XPI" "$OUT/latest.xpi" "$OUT/updates.json" "$LEGACY_HOST:$LEGACY_DIR/"
    echo "also copied it to $LEGACY_HOST:$LEGACY_DIR (for installs older than 0.7.1)"
fi
