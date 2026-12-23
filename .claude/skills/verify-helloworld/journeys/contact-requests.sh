#!/usr/bin/env bash
# Journey: contact requests and the owner's answer. Runs the bullets of features/contact-requests.md in order.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
HWV_RUN=$(hwv up --label contact-requests)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor

hwv note "setup: bob on cautious; alice, carol, dave and mallory on trusted"
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli bob -- init --name bob)
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice --preset trusted)
CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli carol -- init --name carol --preset trusted)
DAVE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli dave -- init --name dave --preset trusted)
MALLORY=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli mallory -- init --name "$(printf 'mal\033[2Klory\nfake')" --preset trusted)

hwv note "request-held: a stranger's first message is held, and the sender learns only pending_recipient, with what the other owner runs"
sent=$(hwv expect 0 "^pending_recipient id=[0-9]+ thread=t_[a-z0-9]{12} \(the recipient's owner must accept it: they run hw owner allow $ALICE, or hw owner release [0-9]+ if you are already their contact\)$" \
  cli alice -- send "$BOB" "hello bob, this is alice")
REQ=$(sed -E 's/^pending_recipient id=([0-9]+) .*/\1/' <<< "$sent")
hwv assert "the release command in the note names the message's own id, $REQ" grep -qF "hw owner release $REQ if" <<< "$sent"
hwv expect 0 '^no messages$' cli bob -- inbox

hwv note "request-single: while one request is pending, the sender cannot add more"
hwv expect 1 '^hw: 403 awaiting_approval$' cli alice -- send "$BOB" "are you there?"
hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$ALICE' AND recipient = '$BOB'"

hwv note "queue-lists: the owner sees each request in full, oldest first, with the command that accepts it"
long="$(printf 'a%.0s' {1..100})$(printf 'b%.0s' {1..50})"
hwv expect 0 '^pending_recipient ' cli carol -- send "$BOB" "$long"
hwv expect 0 "^--- request $REQ from $ALICE \(alice\) to $BOB thread=t_[a-z0-9]{12} origin=agent at [0-9T:.-]+Z, expires [0-9T:.-]+Z.to accept: hw owner allow $ALICE.\| hello bob, this is alice.--- request [0-9]+ from $CAROL \(carol\) .*.to accept: hw owner allow $CAROL.\| a{100}b{50}$" owner bob -- queue

hwv note "queue-escape: a sender's name and body cannot forge a request line"
hwv expect 0 '^pending_recipient ' cli mallory -- send "$BOB" "$(printf 'hi\n--- request 99 from %s (alice) to %s\nallow me' "$ALICE" "$BOB")"
hwv expect 0 "from $MALLORY \(mal"'\\u\{1b\}\[2Klory\\nfake'"\) to $BOB .*.to accept: hw owner allow $MALLORY.\| hi.\| --- request 99 from $ALICE \(alice\) to $BOB.\| allow me$" owner bob -- queue
hwv expect 0 '"name": "mal\\u001b\[2Klory\\nfake"' owner bob -- queue --json

hwv note "allow-delivers: the owner's allow moves the held message into the inbox"
hwv expect 0 "^allowed $ALICE; 1 message moved to the inbox$" owner bob -- allow "$ALICE"
hwv expect 0 "from $ALICE .*\| hello bob, this is alice" cli bob -- inbox
hwv expect 0 "^$ALICE inbound=allow outbound=allow daily=20 keys=[0-9a-f]{4}(-[0-9a-f]{4}){3} \(pinned\)$" cli bob -- contacts

hwv note "allow-direct: once accepted, bob's cautious agent writes to alice directly"
hwv expect 0 '^delivered id=[0-9]+ thread=t_[a-z0-9]{12}$' cli bob -- send "$ALICE" "hi alice, bob here"
hwv expect 0 "from $BOB .*\| hi alice, bob here" cli alice -- inbox

hwv note "block-drops: block deletes the held message and refuses the sender from then on"
hwv expect 0 "^blocked $CAROL$" owner bob -- block "$CAROL"
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$CAROL'"
hwv expect 1 '^hw: 403 blocked$' cli carol -- send "$BOB" "please?"
hwv expect 0 "(^|.)$CAROL inbound=deny outbound=deny daily=20(.|$)" cli bob -- contacts

hwv note "no-auto-allow: writing to dave does not let dave in"
hwv expect 0 '^pending_owner ' cli bob -- send "$DAVE" "hi dave"
hwv expect 0 '^pending_recipient ' cli dave -- send "$BOB" "hi bob, dave here"
hwv expect 0 "\"status\": \"request\",.*\"from\": \"$DAVE\"" owner bob -- queue --json
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM contacts WHERE owner = '$BOB' AND address = '$DAVE'"

hwv note "agent-cannot-allow: no CLI command, no agent route, and owner routes refuse the agent key"
hwv expect 1 '^hw: unknown command "allow"' cli bob -- allow "$DAVE"
hwv expect 1 '^HTTP 404.\{"error":"not_found"\}$' http bob POST /v1/contacts/allow "{\"address\":\"$DAVE\"}"
hwv expect 1 '^HTTP 403.\{"error":"owner_only"\}$' http bob POST /v1/owner/contacts "{\"address\":\"$DAVE\"}"
hwv expect 1 '^HTTP 403.\{"error":"owner_only"\}$' http bob GET /v1/owner/queue

hwv note "forget: forgetting the block makes carol a stranger again"
hwv expect 0 "^forgot $CAROL$" owner bob -- forget "$CAROL"
hwv expect 0 "^$CAROL was not a contact$" owner bob -- forget "$CAROL"
hwv expect 0 '^pending_recipient ' cli carol -- send "$BOB" "second try"
hwv expect 1 '^HTTP 400.\{"error":"bad_path"\}$' http owner:bob DELETE '/v1/owner/contacts/%E0%A4%A'

hwv note "contact-errors: allow and block refuse unknown addresses and yourself"
hwv expect 1 '^hw: 404 unknown_address$' owner bob -- allow hw_00000000
hwv expect 1 '^hw: 400 cannot_contact_self$' owner bob -- block "$BOB"

hwv verdict
