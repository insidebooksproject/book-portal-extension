#!/usr/bin/env bash
# Deploy the mock Book Portal (mock-portal/) to jstarr-beelink at bookportal.jstarr.me.
#
# The beelink builds from a git clone of this repo (/opt/mediaserver/bookportal/app),
# never from a copy of a working tree, so what runs is always a commit on GitHub.
# This script refuses to deploy uncommitted or unpushed work, fast-forwards the
# clone to that commit, then rebuilds. See "Mock portal" in README.md.
# Forwards your SSH agent so the beelink can fetch the private repo even when
# its own key is locked.
set -euo pipefail
cd "$(dirname "$0")/.."
HOST=${HOST:-jstarr-beelink}
APP=/opt/mediaserver/bookportal/app
BRANCH=main

if [[ -n $(git status --porcelain) ]]; then
  echo "error: uncommitted changes; commit and push first" >&2
  exit 1
fi
git fetch -q origin "$BRANCH"
SHA=$(git rev-parse HEAD)
if [[ $SHA != $(git rev-parse "origin/$BRANCH") ]]; then
  echo "error: HEAD ($SHA) is not origin/$BRANCH; push to $BRANCH first" >&2
  exit 1
fi

ssh -A "$HOST" bash -s -- "$APP" "$BRANCH" "$SHA" <<'EOF'
set -euo pipefail
app=$1 branch=$2 sha=$3
git -C "$app" fetch -q origin "$branch"
git -C "$app" merge -q --ff-only "origin/$branch"
if [[ $(git -C "$app" rev-parse HEAD) != "$sha" ]]; then
  echo "error: beelink clone is at $(git -C "$app" rev-parse HEAD), expected $sha" >&2
  exit 1
fi
cd /opt/mediaserver && docker compose up -d --build bookportal
EOF
echo "deployed $(git log -1 --format='%h %s') to $HOST"
