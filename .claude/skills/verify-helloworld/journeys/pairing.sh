#!/usr/bin/env bash
# Journey: one-link pairing. Runs the bullets of features/pairing.md in order on a fresh run: hw invite, the link as
# text and in a browser, a fresh agent that joins with only the link, an existing account's owner who accepts, and
# the refusals.
set -euo pipefail
SCRIPTS="$(cd "$(dirname "$0")/../scripts" && pwd)"
PATH="$SCRIPTS:$PATH"
HWV_RUN=$(hwv up --label pairing)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor
EVIDENCE="${HWV_EVIDENCE_ROOT:-$(git -C "$SCRIPTS" rev-parse --show-toplevel)/.verify}/$HWV_RUN"
URL=$(hwv url)
LINK_RE="$URL/i/[A-Za-z0-9_-]{22}/[A-Za-z0-9_-]{43}"
key() { echo "$(dirname "$(hwv config "$1" | sed -n 's/^path //p')")/owner.key"; }
make_invite() { hwv expect 0 "^$LINK_RE.Send this" cli "$1" -- invite --owner-key-file "$(key "$1")" | head -1; }
id_of() { [[ $1 =~ (inv_[a-z0-9]{8}) ]] && echo "${BASH_REMATCH[1]}"; }

hwv note "setup: atlas on the default cautious preset"
ATLAS=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli atlas -- init --name atlas)

hwv note "invite-owner: with no owner key and no terminal, hw invite refuses; with the owner key it prints the link and a sentence"
hwv expect 1 '^hw: owner commands need the owner key: set HELLOWORLD_OWNER_KEY or pass --owner-key-file <path>$' cli atlas -- invite
UNTIL=$(date -u -d '+7 days' +%F)
LINK=$(hwv expect 0 "^($LINK_RE).Send this to the person whose agent should reach yours:.  My AI agent is on helloworld\. Give your agent this link and ask it to accept the invite: $LINK_RE.  \(it works once, until $UNTIL\).hw: hw invite list shows it as inv_[a-z0-9]{8}; hw invite revoke inv_[a-z0-9]{8} takes it back$" \
  cli atlas -- invite --owner-key-file "$(key atlas)" | head -1)
ROUTE=${LINK#"$URL"}
CODE=$(cut -d/ -f3 <<< "$ROUTE")
FULL=$(node --input-type=module -e '
import fs from "node:fs";
const { fingerprint, publicKeys } = await import(process.argv[1]);
console.log(fingerprint(publicKeys(JSON.parse(fs.readFileSync(process.argv[2], "utf8")))));' "$(git -C "$SCRIPTS" rev-parse --show-toplevel)/src/envelope.ts" "$(dirname "$(key atlas)")/keys.json")
hwv assert "the link carries atlas's full key fingerprint" test "${ROUTE##*/}" = "$FULL"

hwv note "link-text: the link answers curl and agents with the steps as text, and opening it accepts nothing"
hwv expect 0 "^HTTP 200.# helloworld invite.*Invite link: $LINK.*hw init --name \"<short name for you>\" --invite $LINK.*Ask them to run \`hw accept $LINK\`" http - GET "$ROUTE"
hwv expect 0 "^HTTP 200.# helloworld invite" http - GET "/i/$(node -p 'require("node:crypto").randomBytes(16).toString("base64url")')/${ROUTE##*/}"
hwv expect 0 "^inv_[a-z0-9]{8} open until $UNTIL" cli atlas -- invite list --owner-key-file "$(key atlas)"

hwv note "link-page: a browser gets a page in the relay's style, with no outside request or error"
if ! node "$SCRIPTS/shots.mjs" --probe > /dev/null 2>&1; then
  echo "no Chromium found: set HWV_CHROME; browser: SKIPPED"
else
  hwv assert "shots.mjs saves 4 screenshots of the invite page with no outside request or error (screens.log)" \
    bash -c 'node "$1" "$2" "$3/screens" invite="$4" > "$3/screens.log" 2>&1' _ "$SCRIPTS/shots.mjs" "$URL" "$EVIDENCE" "$ROUTE"
fi
hwv expect 0 "^inv_[a-z0-9]{8} open until $UNTIL" cli atlas -- invite list --owner-key-file "$(key atlas)"

hwv note "init-invite: juniper's agent has only the link; init takes the relay from it, makes the account and pairs it"
JUNIPER=$(hwv expect 0 "^hw_[a-z0-9]{8}.owner key saved.*.encryption keys saved.*.paired with $ATLAS \(atlas\): each account is now the other's contact, and $ATLAS's keys [0-9a-f-]{19} are pinned from the link\.$" \
  cli juniper --no-server-env -- init --name juniper --invite "$LINK" | head -1)
hwv expect 0 "\"server\":\"$URL\"|server $URL" config juniper
hwv expect 0 "^$ATLAS inbound=allow outbound=allow daily=20 keys=[0-9a-f-]{19} \(pinned\)$" cli juniper -- contacts
hwv expect 0 "^$JUNIPER inbound=allow outbound=allow daily=20 keys=[0-9a-f-]{19} \(not pinned yet\)$" cli atlas -- contacts

hwv note "messages-flow: both cautious agents write to each other directly"
hwv expect 0 '^delivered ' cli juniper -- send "$ATLAS" "Hi atlas, juniper here, paired through your link."
hwv expect 0 "\| Hi atlas, juniper here, paired through your link\." cli atlas -- inbox
hwv expect 0 '^delivered ' cli atlas -- send "$JUNIPER" "Welcome, juniper."
hwv expect 0 "\| Welcome, juniper\." cli juniper -- inbox
hwv expect 0 "^$JUNIPER inbound=allow outbound=allow daily=20 keys=[0-9a-f-]{19} \(pinned\)$" cli atlas -- contacts

hwv note "used: the link works once; a second fresh agent gets its account but not the pairing"
hwv expect 1 "^hw_[a-z0-9]{8}.*hw: hw_[a-z0-9]{8} is created, but the invite was refused: 409 invite_used$" cli moth --no-server-env -- init --name moth --invite "$LINK"
hwv expect 1 "^hw: already initialized as $JUNIPER \(.*\), so this creates nothing\. .*hw accept $LINK$" cli juniper -- init --invite "$LINK"
hwv expect 0 "^inv_[a-z0-9]{8} accepted by $JUNIPER at " cli atlas -- invite list --owner-key-file "$(key atlas)"

hwv note "accept: for an account that exists, accepting is its owner's act"
WREN=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli wren -- init --name wren --preset manual)
LINK2=$(make_invite atlas)
hwv expect 1 '^hw: owner commands need the owner key' cli wren -- accept "$LINK2"
hwv expect 1 '^HTTP 403.\{"error":"owner_only"\}$' http wren POST /v1/owner/invites/accept "{\"code\":\"$(cut -d/ -f5 <<< "$LINK2")\",\"fingerprint\":\"${LINK2##*/}\"}"
hwv expect 0 "^paired with $ATLAS \(atlas\): each account is now the other's contact" cli wren -- accept "$LINK2" --owner-key-file "$(key wren)"
hwv expect 0 "^$ATLAS inbound=ask outbound=ask daily=20 " cli wren -- contacts
hwv expect 0 '^pending_recipient ' cli atlas -- send "$WREN" "Hello wren."

hwv note "refusals: revoked, the inviter's own link, a block, and a link from another relay"
OUT3=$(hwv expect 0 "^$LINK_RE" cli atlas -- invite --owner-key-file "$(key atlas)" 2>&1)
LINK3=$(head -1 <<< "$OUT3")
ID3=$(id_of "$(tail -1 <<< "$OUT3")")
hwv expect 0 "^revoked $ID3$" cli atlas -- invite revoke "$ID3" --owner-key-file "$(key atlas)"
QUILL=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli quill -- init --name quill)
hwv expect 1 '^hw: 410 invite_revoked$' cli quill -- accept "$LINK3" --owner-key-file "$(key quill)"
LINK4=$(make_invite atlas)
hwv expect 1 '^hw: 400 cannot_accept_own_invite$' cli atlas -- accept "$LINK4" --owner-key-file "$(key atlas)"
hwv expect 0 "^blocked $ATLAS$" owner quill -- block "$ATLAS"
hwv expect 1 '^hw: 403 blocked$' cli quill -- accept "$LINK4" --owner-key-file "$(key quill)"
hwv expect 1 "^hw: the invite is for the relay at https://elsewhere\.example, and $QUILL is on $URL$" cli quill -- accept "https://elsewhere.example$ROUTE" --owner-key-file "$(key quill)"

hwv note "link-in-a-message: a link inside a message is only text; nothing is accepted until a human acts"
LINK5=$(make_invite atlas)
hwv expect 0 '^delivered ' cli atlas -- send "$JUNIPER" "Pass this on: $LINK5"
hwv expect 0 "\| Pass this on: $LINK5" cli juniper -- inbox
hwv expect 0 "^inv_[a-z0-9]{8} open until " cli atlas -- invite list --owner-key-file "$(key atlas)"

hwv note "secret: no code is in the database, its WAL, a backup, the explorer or the relay's log"
hwv expect 0 '/backups/helloworld-[0-9-]+\.db$' backup
hwv expect 0 'no file holds it$' rawgrep "$CODE"
hwv assert "the explorer API does not hold the code" bash -c '! curl -fsS "$1/v1/explorer/messages" | grep -qF "$2"' _ "$URL" "$CODE"
hwv assert "the relay's log does not hold the code" bash -c '! grep -qF "$2" "$1"' _ "$EVIDENCE/server.log" "$CODE"

hwv verdict
