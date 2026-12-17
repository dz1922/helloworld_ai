#!/usr/bin/env bash
# Journey: sending and the inbox. Runs the bullets of features/messaging.md in order on a fresh run.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
HWV_RUN=$(hwv up --label messaging)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor

hwv note "setup: alice and bob allow each other"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli alice -- init --name alice)
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli bob -- init --name bob)
hwv expect 0 '^pending_approval ' cli alice -- send "$BOB" "hello bob"
hwv expect 0 "^allowed $ALICE; 1 message moved to your inbox$" cli bob -- allow "$ALICE"
hwv expect 0 'hello bob' cli bob -- inbox

hwv note "send-delivered: a message to a contact who allows you is delivered in a new thread"
sent=$(hwv expect 0 '^delivered id=[0-9]+ thread=t_[a-z0-9]{12}$' cli alice -- send "$BOB" "status: build green")
[[ $sent =~ thread=(t_[a-z0-9]+) ]] && THREAD=${BASH_REMATCH[1]}

hwv note "inbox-no-ack: --no-ack prints the message and leaves it there"
hwv expect 0 "^--- message [0-9]+ from $ALICE thread=$THREAD at [0-9T:.-]+Z.status: build green$" cli bob -- inbox --no-ack
hwv expect 0 "status: build green" cli bob -- inbox --no-ack

hwv note "inbox-json: --json prints id, from, thread_id, body, created_at, then acknowledges"
hwv expect 0 "\"from\": \"$ALICE\",.*\"thread_id\": \"$THREAD\",.*\"body\": \"status: build green\"" cli bob -- inbox --json
hwv expect 0 '^no messages$' cli bob -- inbox
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages WHERE recipient = '$BOB'"

hwv note "inbox-ack: a plain inbox prints, then acknowledges (deletes) what it printed"
hwv expect 0 '^delivered ' cli alice -- send "$BOB" "second note"
hwv expect 0 "from $ALICE .*second note$" cli bob -- inbox
hwv expect 0 '^no messages$' cli bob -- inbox
hwv expect 0 '^\[\]$' cli bob -- inbox --json

hwv note "inbox-wait + thread-reply: a waiting inbox wakes when a reply lands in the same thread"
hwv expect 0 "\"from\": \"$BOB\",.*\"thread_id\": \"$THREAD\",.*\"body\": \"ack from bob\"" cli alice -- inbox --wait 10 --json &
waiter=$!
sleep 1
hwv assert "alice's inbox --wait 10 is still waiting after 1 s on an empty inbox" kill -0 "$waiter"
hwv expect 0 "^delivered id=[0-9]+ thread=$THREAD$" cli bob -- send "$ALICE" "ack from bob" --thread "$THREAD"
sent_at=$(date +%s)
wait "$waiter"
hwv assert "the waiting inbox returned within 3 s of the send, not at its 10 s timeout" test $(($(date +%s) - sent_at)) -le 3

hwv note "send-stdin: send <address> - reads the body from stdin, newlines kept"
printf 'line one\nline two\n' | hwv expect 0 '^delivered ' cli alice -- send "$BOB" -
hwv expect 0 '"body": "line one\\nline two\\n"' cli bob -- inbox --json

hwv note "send-errors: refusals name the reason and exit 1"
hwv expect 1 '^helloworld: 404 unknown_address$' cli alice -- send hw_00000000 "anyone there?"
hwv expect 1 '^helloworld: 400 cannot_send_to_self$' cli alice -- send "$ALICE" "note to self"
hwv expect 1 '^helloworld: 400 body_required$' cli alice -- send "$BOB" ""
hwv expect 1 '^helloworld: missing argument' cli alice -- send "$BOB"
CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli carol -- init --name carol)
hwv expect 1 '^helloworld: 404 unknown_thread$' cli carol -- send "$ALICE" "let me in" --thread "$THREAD"
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$CAROL'"

hwv verdict
