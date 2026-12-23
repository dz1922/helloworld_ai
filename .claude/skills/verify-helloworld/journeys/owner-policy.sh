#!/usr/bin/env bash
# Journey: owner keys and policies. Runs the bullets of features/owner-policy.md in order on a fresh run.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
HWV_RUN=$(hwv up --label owner-policy)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor
first_id() { node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))[0].id'; }

hwv note "setup: alice on cautious, bob and carol on trusted; alice's and bob's owners add each other"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice)
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli bob -- init --name bob --preset trusted)
CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli carol -- init --name carol --preset trusted)
hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB"
hwv expect 0 "^allowed $ALICE$" owner bob -- allow "$ALICE"

hwv note "owner-key-required: no key, an unreadable key file, the env var, and each key on the other's routes"
hwv expect 1 '^hw: owner commands need the owner key: set HELLOWORLD_OWNER_KEY or pass --owner-key-file <path>$' cli alice -- owner queue
hwv expect 1 '^hw: cannot read owner key file /nonexistent/owner\.key: ENOENT$' cli alice -- owner queue --owner-key-file /nonexistent/owner.key
hwv expect 0 '^nothing waiting for you$' owner alice --env -- queue
hwv expect 1 '^HTTP 403.\{"error":"owner_only"\}$' http alice PUT /v1/owner/policy '{"preset":"trusted"}'
hwv expect 1 '^HTTP 403.\{"error":"agent_only"\}$' http owner:alice POST /v1/messages "{\"to\":\"$BOB\",\"body\":\"x\"}"
hwv expect 0 '^preset: cautious' cli alice -- policy

hwv note "presets: the owner switches presets and the agent sees each"
hwv expect 0 '^preset: manual.contacts: inbound=ask outbound=ask daily=20.strangers: inbound=ask outbound=ask$' owner alice -- policy manual
hwv expect 0 '^preset: manual' cli alice -- policy
hwv expect 1 '^hw: 400 bad_policy$' owner alice -- policy open
hwv expect 0 '^preset: cautious' owner alice -- policy cautious

hwv note "custom-policy + strangers-deny (HTTP only): a custom policy that refuses strangers"
hwv expect 0 '^HTTP 200.\{"preset":null,' http owner:bob PUT /v1/owner/policy '{"contacts":{"inbound":"allow","outbound":"allow","daily":100},"strangers":{"inbound":"deny","outbound":"allow"}}'
hwv expect 0 '^preset: \(custom\).contacts: inbound=allow outbound=allow daily=100.strangers: inbound=deny outbound=allow$' cli bob -- policy
hwv expect 1 '^hw: 403 not_accepting$' cli carol -- send "$BOB" "hi bob"
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$CAROL'"

hwv note "contact-rule: per-contact overrides, and their validation"
hwv expect 1 '^hw: --daily takes a whole number$' owner alice -- allow "$BOB" --daily x
hwv expect 1 '^hw: 400 bad_contact$' owner alice -- allow "$BOB" --inbound maybe
hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB" --outbound deny
hwv expect 0 "^$BOB inbound=allow outbound=deny daily=20 keys=[0-9a-f]{4}(-[0-9a-f]{4}){3} \((pinned|not pinned yet)\)$" cli alice -- contacts

hwv note "outbound-deny: the agent cannot write to a contact its owner denied, and nothing is stored"
hwv expect 1 '^hw: 403 outbound_denied$' cli alice -- send "$BOB" "hi"
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$ALICE'"

hwv note "owner-send: the owner's message skips its own side's ask and arrives as origin owner"
hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB" --outbound ask
hwv expect 0 "^$BOB inbound=allow outbound=ask daily=20 keys=[0-9a-f]{4}(-[0-9a-f]{4}){3} \((pinned|not pinned yet)\)$" cli alice -- contacts
hwv expect 0 '^delivered id=[0-9]+ thread=t_[a-z0-9]{12}$' owner alice -- send "$BOB" "from alice's human"
ID=$(hwv expect 0 '"origin": "owner",.*"released": false,.*"body": "from alice'"'"'s human"' cli bob -- inbox --json | first_id)
hwv expect 0 '^acked 1$' cli bob -- ack "$ID"

hwv note "origin-stamp: an origin field in the agent's request is ignored"
SEALED=$(hwv seal bob "$ALICE" "from bob's agent" | node -p 'JSON.stringify({ ...JSON.parse(require("node:fs").readFileSync(0, "utf8")), origin: "owner" })')
hwv expect 0 '^HTTP 200.\{"id":[0-9]+,"thread_id":"t_[a-z0-9]{12}","status":"delivered"\}$' http -H 'HW-Envelope: 1' bob POST /v1/messages "$SEALED"
hwv expect 0 '"origin": "agent",.*"body": "from bob'"'"'s agent"' cli alice -- inbox --json

hwv note "daily-limit: past the recipient's daily number the message waits for the recipient's owner, past the sender's for the sender's"
hwv expect 0 "^allowed $ALICE$" owner bob -- allow "$ALICE" --daily 2
hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB" --outbound allow --daily 3
hwv expect 0 '^delivered ' cli alice -- send "$BOB" "1"
hwv expect 0 '^delivered ' cli alice -- send "$BOB" "2"
hwv expect 0 '^pending_recipient ' cli alice -- send "$BOB" "3"
hwv expect 0 '^pending_owner ' cli alice -- send "$BOB" "4"
hwv expect 0 '"status": "held_in",.*"body": "3"' owner bob -- queue --json
hwv expect 0 '"status": "held_out",.*"body": "4"' owner alice -- queue --json
hwv expect 0 '^\{"count":3\}$' db "SELECT count FROM sent_daily WHERE sender = '$ALICE' AND recipient = '$BOB'"
hwv expect 0 '^delivered ' cli bob -- send "$ALICE" "reply"

hwv verdict
