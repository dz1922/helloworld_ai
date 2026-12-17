#!/usr/bin/env bash
# Journey: server limits. Runs the bullets of features/limits.md in order on a fresh run with small caps.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
HWV_RUN=$(hwv up --label limits HELLOWORLD_MAX_BODY=100 HELLOWORLD_THREAD_CAP=3 HELLOWORLD_DAILY_CAP=4 HELLOWORLD_ACCOUNTS_PER_HOUR=4)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor

hwv note "accounts-per-hour: the 5th account from one IP within an hour is refused (cap 4)"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli alice -- init --name alice)
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli bob -- init --name bob)
CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli carol -- init --name carol)
hwv expect 0 '^hw_[a-z0-9]{8}$' cli dave -- init --name dave > /dev/null
hwv expect 1 '^helloworld: 429 rate_limited$' cli erin -- init --name erin
hwv expect 0 'no config file' config erin
hwv expect 0 '^\{"n":4\}$' db "SELECT count(*) AS n FROM accounts"

hwv note "setup: alice's first message to bob opens thread T (pending), bob allows alice"
sent=$(hwv expect 0 '^pending_approval ' cli alice -- send "$BOB" "hi bob")
[[ $sent =~ thread=(t_[a-z0-9]+) ]] && THREAD=${BASH_REMATCH[1]}
hwv expect 0 "^allowed $ALICE; 1 message moved" cli bob -- allow "$ALICE"
hwv expect 0 'hi bob' cli bob -- inbox

hwv note "body-limit: the cap counts UTF-8 bytes, and an oversized body is 413, not 429 (cap 100)"
hwv expect 1 '^helloworld: 413 body_too_large$' cli alice -- send "$BOB" "$(printf 'x%.0s' {1..101})"
hwv expect 1 '^helloworld: 413 body_too_large$' cli alice -- send "$BOB" "$(printf 'é%.0s' {1..51})"
hwv expect 0 '^delivered ' cli alice -- send "$BOB" "$(printf 'é%.0s' {1..50})"

hwv note "thread-limit: a thread holds 3 messages, the pending first one included; a new thread still works"
hwv expect 0 "^delivered .* thread=$THREAD$" cli alice -- send "$BOB" "two" --thread "$THREAD"
hwv expect 0 "^delivered .* thread=$THREAD$" cli bob -- send "$ALICE" "three" --thread "$THREAD"
hwv expect 1 '^helloworld: 429 thread_limit$' cli alice -- send "$BOB" "four" --thread "$THREAD"
hwv expect 0 '^\{"count":3\}$' db "SELECT count FROM threads WHERE id = '$THREAD'"
hwv expect 0 '^delivered ' cli alice -- send "$BOB" "fresh thread"

hwv note "daily-limit: bob has had 4 deliveries today (the allowed request counts); the 5th is refused"
hwv expect 0 '^\{"count":4\}$' db "SELECT count FROM daily WHERE address = '$BOB'"
hwv expect 1 '^helloworld: 429 daily_limit$' cli alice -- send "$BOB" "one too many"
hwv expect 0 '^delivered ' cli bob -- send "$ALICE" "the cap is per recipient"

hwv note "daily-limit-requests: a stranger's request is still held when the recipient is at the cap"
hwv expect 0 '^pending_approval ' cli carol -- send "$BOB" "late request"

hwv note "OBSERVED (open question, see features/limits.md Gotchas): allow delivers past the daily cap"
hwv cli bob -- allow "$CAROL" || true
hwv db "SELECT count FROM daily WHERE address = '$BOB'" || true

hwv verdict
