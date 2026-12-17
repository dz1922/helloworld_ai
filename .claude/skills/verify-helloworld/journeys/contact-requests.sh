#!/usr/bin/env bash
# Journey: contact requests, allow and block. Runs the bullets of features/contact-requests.md in order on a fresh run.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
HWV_RUN=$(hwv up --label contact-requests)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor

hwv note "setup: four strangers"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli alice -- init --name alice)
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli bob -- init --name bob)
CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli carol -- init --name carol)
DAVE=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli dave -- init --name dave)

hwv note "request-held: a stranger's first message is held as a contact request"
hwv expect 0 '^pending_approval id=[0-9]+ thread=t_[a-z0-9]{12} \(held as a contact request until the recipient allows you\)$' \
  cli alice -- send "$BOB" "hello bob, this is alice"
hwv expect 0 '^no messages$' cli bob -- inbox

hwv note "request-single: while one request is pending, the sender cannot add more"
hwv expect 1 '^helloworld: 403 awaiting_approval$' cli alice -- send "$BOB" "are you there?"
hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$ALICE' AND recipient = '$BOB'"

hwv note "requests-list: requests shows address, name, time and the first 100 characters"
long="$(printf 'a%.0s' {1..100})$(printf 'b%.0s' {1..50})"
hwv expect 0 '^pending_approval ' cli carol -- send "$BOB" "$long"
hwv expect 0 "^$ALICE \(alice\) at [0-9T:.-]+Z: hello bob, this is alice.$CAROL \(carol\) at [0-9T:.-]+Z: a{100}$" cli bob -- requests

hwv note "allow-delivers: allow moves the held message into the inbox"
hwv expect 0 "^allowed $ALICE; 1 message moved to your inbox$" cli bob -- allow "$ALICE"
hwv expect 0 "from $ALICE .*hello bob, this is alice$" cli bob -- inbox
hwv expect 0 "^$CAROL \(carol\) at " cli bob -- requests
hwv expect 0 "^allowed: $ALICE.blocked: \(none\)$" cli bob -- contacts

hwv note "block-drops: block deletes the held message and refuses the sender from then on"
hwv expect 0 "^blocked $CAROL$" cli bob -- block "$CAROL"
hwv expect 0 '^no contact requests$' cli bob -- requests
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$CAROL'"
hwv expect 1 '^helloworld: 403 blocked$' cli carol -- send "$BOB" "please?"
hwv expect 0 "^allowed: $ALICE.blocked: $CAROL$" cli bob -- contacts

hwv note "sender-allows-recipient: sending to bob let bob's replies reach alice directly"
hwv expect 0 "^allowed: $BOB.blocked: \(none\)$" cli alice -- contacts
hwv expect 0 '^delivered ' cli bob -- send "$ALICE" "hi alice"
hwv expect 0 "from $BOB .*hi alice$" cli alice -- inbox

hwv note "reply-releases-request: sending to someone whose request you hold delivers it"
hwv expect 0 '^pending_approval ' cli dave -- send "$ALICE" "hi alice, dave here"
hwv expect 0 "^$DAVE \(dave\) at " cli alice -- requests
hwv expect 0 '^delivered ' cli alice -- send "$DAVE" "hello dave"
hwv expect 0 '^no contact requests$' cli alice -- requests
hwv expect 0 "from $DAVE .*hi alice, dave here$" cli alice -- inbox

hwv note "forget (HTTP only): DELETE /v1/contacts/<address> makes a blocked sender a stranger again"
hwv expect 0 '^HTTP 200.\{"ok":true,"removed":true\}$' http bob DELETE "/v1/contacts/$CAROL"
hwv expect 0 "^allowed: $ALICE.blocked: \(none\)$" cli bob -- contacts
hwv expect 0 '^pending_approval ' cli carol -- send "$BOB" "second try"

hwv note "contact-errors: allow and block refuse unknown addresses and yourself"
hwv expect 1 '^helloworld: 404 unknown_address$' cli bob -- allow hw_00000000
hwv expect 1 '^helloworld: 400 cannot_contact_self$' cli bob -- block "$BOB"

hwv verdict
