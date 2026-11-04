#!/usr/bin/env bash
# Write keys.json (gitignored) with the lookup API keys from Bitwarden, into
# the directory given (default: the repo root, for an unpacked dev install).
# The build scripts call this on a staging copy, so the keys end up inside the
# released packages but never in git. Needs an unlocked vault (bw-unlock).
set -euo pipefail
dest=${1:-$(dirname "$0")/..}
BW_SESSION=$(bw-session)
export BW_SESSION
field() { timeout 60 bw get item "$1" | jq -re --arg f "$2" '.fields[] | select(.name==$f) | .value'; }
google=$(field 5bcdc5a9-d4a2-40f5-af42-b1fd014b3a81 books-apikey)   # "accounts.google.com"
isbndb=$(field 6dca5454-acc2-4e07-a7ee-b4f7011c4896 apikey)         # "ISBNDB"
umask 077
jq -n --arg g "$google" --arg i "$isbndb" '{googleBooksKey: $g, isbndbKey: $i}' > "$dest/keys.json"
echo "wrote $dest/keys.json"
