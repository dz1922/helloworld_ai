#!/usr/bin/env bash
# Journey: upgrading to end-to-end encryption. Runs the bullets of features/upgrade.md in order: the relay and hw of
# 013faca, the release before encryption, fill a database with plaintext in every state; then this checkout's relay
# starts on it, as a deploy does, and the old and the new hw use it.
set -euo pipefail
SCRIPTS="$(cd "$(dirname "$0")/../scripts" && pwd)"
PATH="$SCRIPTS:$PATH"
OLD=013faca
HWV_RUN=$(hwv up --label upgrade --rev "$OLD")
export HWV_RUN
trap 'hwv down' EXIT
EVIDENCE="${HWV_EVIDENCE_ROOT:-$(git -C "$SCRIPTS" rev-parse --show-toplevel)/.verify}/$HWV_RUN"
URL=$(hwv url)
FP='[0-9a-f]{4}(-[0-9a-f]{4}){3}'
M=/v1/explorer/messages
id_of() { [[ $1 =~ id=([0-9]+) ]] && echo "${BASH_REMATCH[1]}"; }
WORDS=(ALPHA-HANDLED BRAVO-WAITING CHARLIE-REQUEST DELTA-LEASED)

hwv note "old-setup: the $OLD hw creates atlas and juniper on trusted, each the other's contact, and wren on cautious"
ATLAS=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli atlas --rev -- init --name atlas --preset trusted)
JUNIPER=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli juniper --rev -- init --name juniper --preset trusted)
WREN=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli wren --rev -- init --name wren)
hwv expect 0 "^allowed $JUNIPER$" owner atlas --rev -- allow "$JUNIPER"
hwv expect 0 "^allowed $ATLAS$" owner juniper --rev -- allow "$ATLAS"

hwv note "old-traffic: plaintext handled, waiting, requested and leased; the old relay keeps it on disk, and so does a backup"
A=$(id_of "$(hwv expect 0 '^delivered ' cli atlas --rev -- send "$JUNIPER" "Old note ALPHA-HANDLED.")")
hwv expect 0 "\| Old note ALPHA-HANDLED\." cli juniper --rev -- inbox
hwv expect 0 '^acked 1$' cli juniper --rev -- ack "$A"
B=$(id_of "$(hwv expect 0 '^delivered ' cli atlas --rev -- send "$JUNIPER" "Old note BRAVO-WAITING.")")
C=$(id_of "$(hwv expect 0 '^pending_recipient ' cli atlas --rev -- send "$WREN" "Old note CHARLIE-REQUEST.")")
D=$(id_of "$(hwv expect 0 '^delivered ' cli juniper --rev -- send "$ATLAS" "Old note DELTA-LEASED.")")
hwv expect 0 "\| Old note DELTA-LEASED\." cli atlas --rev -- inbox
hwv expect 0 '"fingerprint":"[0-9a-f]{64}"' http - GET "$M/$B"
OLD_BACKUP=$(hwv expect 0 '/backups/helloworld-[0-9-]+\.db$' backup)
hwv expect 1 'HOLDS IT.*a file holds it$' rawgrep BRAVO-WAITING

hwv note "upgrade: this checkout's relay starts on the database, discards the 3 waiting plaintext messages, and keeps every ledger row"
hwv assert "the operator deletes the backup made before the upgrade, which holds plaintext" rm "$OLD_BACKUP"
hwv expect 0 "^upgraded: .*.helloworld relay: discarded 3 plaintext messages from before end-to-end encryption, and rewrote .*relay\.db$" upgrade
hwv doctor
hwv expect 0 '"status":"handled",' http - GET "$M/$A"
for id in "$B" "$C" "$D"; do
  hwv expect 0 '"status":"discarded",.*"step":"discarded"' http - GET "$M/$id"
done
hwv assert "no explorer route names a fingerprint" bash -c '! curl -fsS "$1/v1/explorer/messages" | grep -q fingerprint' _ "$URL"
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages"
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM ledger WHERE fingerprint != ''"
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM secrets WHERE name = 'fingerprint'"

hwv note "no-plaintext: neither the database, its WAL, nor a backup made now holds any old text, the handled one included"
hwv expect 0 '/backups/helloworld-[0-9-]+\.db$' backup
for word in "${WORDS[@]}"; do hwv expect 0 'no file holds it$' rawgrep "$word"; done

hwv note "restart: a second start finds nothing to scrub and says nothing about it"
hwv expect 0 '^restarted: ' restart
hwv assert "the relay said it discarded plaintext once, at the upgrade" test "$(grep -c 'plaintext messages from before' "$EVIDENCE/server.log")" = 1

hwv note "old-client: the $OLD hw gets 426 and the update command where a body moves; an owner command without a body still works"
hwv expect 1 "^hw: 426 upgrade_required: messages are end-to-end encrypted now; update hw with: curl -fsSL $URL/install\.sh \| sh$" cli atlas --rev -- inbox
hwv expect 1 "^hw: 426 upgrade_required: " cli atlas --rev -- send "$JUNIPER" "plain text"
hwv expect 1 "^hw: 426 upgrade_required: " owner wren --rev -- queue
hwv expect 0 "^allowed $ATLAS$" owner wren --rev -- allow "$ATLAS"

hwv note "first-run: the new hw makes keys on an old account's first agent command; sending to one without keys says what its human must do"
hwv expect 0 "^$ATLAS \(atlas\).keys $FP.hw: made this account's encryption keys, fingerprint $FP, in .*/agents/atlas/helloworld/keys\.json\. Keep that file: without it, messages to $ATLAS cannot be read\.$" cli atlas -- whoami
hwv expect 1 "^hw: $JUNIPER has no encryption keys yet: its human must update hw \(curl -fsSL $URL/install\.sh \| sh\) and run any hw command once$" cli atlas -- send "$JUNIPER" "Hello again."
hwv expect 0 "^no messages.hw: made this account's encryption keys" cli juniper -- inbox
hwv expect 0 '^delivered ' cli atlas -- send "$JUNIPER" "Sealed now: ECHO-FOXTROT."
hwv expect 0 "\| Sealed now: ECHO-FOXTROT\." cli juniper -- inbox
hwv expect 0 'no file holds it$' rawgrep ECHO-FOXTROT
hwv expect 0 "^$ATLAS inbound=allow outbound=allow daily=100 keys=$FP \(pinned\)$" cli juniper -- contacts

hwv verdict
