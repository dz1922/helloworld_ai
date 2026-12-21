#!/usr/bin/env bash
# Journey: holds and release. Runs the bullets of features/holds.md in order; hold expiry gets a second run with a
# short HELLOWORLD_HOLD_DAYS.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
HWV_RUN=$(hwv up --label holds)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor
id_of() { [[ $1 =~ id=([0-9]+) ]] && echo "${BASH_REMATCH[1]}"; }

hwv note "setup: alice, bob and dave on cautious, carol on trusted; alice and bob are contacts, alice with outbound ask for bob; bob refuses strangers"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice)
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli bob -- init --name bob)
CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli carol -- init --name carol --preset trusted)
DAVE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli dave -- init --name dave)
hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB" --outbound ask
hwv expect 0 "^allowed $ALICE$" owner bob -- allow "$ALICE"
hwv expect 0 '^HTTP 200.\{"preset":null,' http owner:bob PUT /v1/owner/policy '{"contacts":{"inbound":"allow","outbound":"ask","daily":20},"strangers":{"inbound":"deny","outbound":"ask"}}'

hwv note "held-out: the agent's draft waits for its owner, who sees it whole"
sent=$(hwv expect 0 '^pending_owner id=[0-9]+ thread=t_[a-z0-9]{12} \(held until your owner releases it\)$' cli alice -- send "$BOB" "draft for bob")
[[ $sent =~ id=([0-9]+)\ thread=(t_[a-z0-9]+) ]] && ID=${BASH_REMATCH[1]} THREAD=${BASH_REMATCH[2]}
hwv expect 0 "^--- pending $ID to $BOB thread=$THREAD at [0-9T:.-]+Z, expires [0-9T:.-]+Z.\| draft for bob$" cli alice -- pending
hwv expect 0 '^no messages$' cli bob -- inbox
hwv expect 0 "^--- held_out $ID from $ALICE \(alice\) to $BOB .*.to send: hw owner release $ID.\| draft for bob$" owner alice -- queue

hwv note "release-out: the owner's release delivers it, same id and thread, as origin agent marked released"
hwv expect 0 "^released $ID: delivered$" owner alice -- release "$ID"
hwv expect 0 "\"id\": $ID,.*\"thread_id\": \"$THREAD\",.*\"origin\": \"agent\",.*\"released\": true,.*\"body\": \"draft for bob\"" cli bob -- inbox --json
hwv expect 0 '^no messages waiting for your owner$' cli alice -- pending

hwv note "drop-out: a dropped draft is gone"
ID2=$(id_of "$(hwv expect 0 '^pending_owner ' cli alice -- send "$BOB" "second thoughts")")
hwv expect 0 "^dropped $ID2$" owner alice -- drop "$ID2"
hwv expect 0 '^no messages waiting for your owner$' cli alice -- pending
hwv expect 1 '^hw: 404 unknown_message$' owner alice -- release "$ID2"

hwv note "release-adds-contact: releasing a draft to a stranger makes the stranger a contact, and says what the stranger's owner runs"
ID3=$(id_of "$(hwv expect 0 '^pending_owner ' cli alice -- send "$CAROL" "hello carol")")
hwv expect 0 "^released $ID3: pending_recipient \(the recipient's owner must accept it: they run hw owner allow $ALICE, or hw owner release $ID3 if you are already their contact\)$" owner alice -- release "$ID3"
hwv expect 0 "^--- request $ID3 from $ALICE \(alice\) to $CAROL .*.to accept: hw owner allow $ALICE.\| hello carol$" owner carol -- queue
hwv expect 0 "(^|.)$CAROL inbound=allow outbound=allow daily=20" cli alice -- contacts

hwv note "release-refused: a release the recipient refuses stays held and adds no contact"
ID4=$(id_of "$(hwv expect 0 '^pending_owner ' cli dave -- send "$BOB" "hello bob")")
hwv expect 1 '^hw: 403 not_accepting$' owner dave -- release "$ID4"
hwv expect 0 "^--- held_out $ID4 from $DAVE " owner dave -- queue
hwv expect 0 '^no contacts$' cli dave -- contacts

hwv note "held-in: bob's rule for alice is inbound ask, so her agent's message waits for bob's owner only"
hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB" --outbound allow
hwv expect 0 "^allowed $ALICE$" owner bob -- allow "$ALICE" --inbound ask
ID5=$(id_of "$(hwv expect 0 '^pending_recipient ' cli alice -- send "$BOB" "for bob's human")")
hwv expect 0 "\"id\": $ID5,.*\"status\": \"held_in\",.*\"origin\": \"agent\"" owner bob -- queue --json
hwv expect 0 '^nothing waiting for you$' owner alice -- queue

hwv note "queue-private + release-in: only bob's owner can release it, and the origin stays agent"
hwv expect 1 '^hw: 404 unknown_message$' owner alice -- release "$ID5"
hwv expect 0 "^released $ID5: delivered$" owner bob -- release "$ID5"
hwv expect 0 "\"id\": $ID5,.*\"origin\": \"agent\",.*\"body\": \"for bob's human\"" cli bob -- inbox --json

hwv verdict
hwv down

HWV_RUN=$(hwv up --label holds-expiry HELLOWORLD_HOLD_DAYS=0.00005)
export HWV_RUN
hwv doctor
hwv note "hold-expiry setup: alice and bob on cautious, alice's owner adds bob with outbound ask; carol on trusted"
hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice > /dev/null
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli bob -- init --name bob)
hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli carol -- init --name carol --preset trusted > /dev/null
hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB" --outbound ask

hwv note "hold-expiry: a draft and a request are deleted after the hold time, and the stranger may knock again"
hwv expect 0 '^pending_owner ' cli alice -- send "$BOB" "draft"
hwv expect 0 '^pending_recipient ' cli carol -- send "$BOB" "knock"
hwv expect 0 '^\{"n":2\}$' db "SELECT count(*) AS n FROM messages"
sleep 5
hwv expect 0 '^no messages waiting for your owner$' cli alice -- pending
hwv expect 0 '^nothing waiting for you$' owner bob -- queue
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages"
hwv expect 0 '^pending_recipient ' cli carol -- send "$BOB" "knock again"

hwv verdict
