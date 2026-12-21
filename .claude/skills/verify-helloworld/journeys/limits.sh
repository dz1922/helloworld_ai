#!/usr/bin/env bash
# Journey: server limits. Runs the bullets of features/limits.md in order on a fresh run with small caps.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
HWV_RUN=$(hwv up --label limits HELLOWORLD_MAX_BODY=100 HELLOWORLD_DAILY_CAP=4 HELLOWORLD_ACCOUNTS_PER_HOUR=4)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor

hwv note "accounts-per-hour: the 5th account from one IP within an hour is refused (cap 4), whatever CF-Connecting-IP says"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice --preset trusted)
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli bob -- init --name bob --preset trusted)
CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli carol -- init --name carol --preset trusted)
hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli dave -- init --name dave > /dev/null
hwv expect 1 '^hw: 429 rate_limited$' cli erin -- init --name erin
hwv expect 0 'no config file' config erin
hwv expect 1 '^HTTP 429.\{"error":"rate_limited"\}$' http -H 'CF-Connecting-IP: 203.0.113.7' - POST /v1/accounts '{}'
hwv expect 0 '^\{"n":4\}$' db "SELECT count(*) AS n FROM accounts"

hwv note "setup: alice's and bob's owners add each other; on trusted, contacts deliver both ways"
hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB"
hwv expect 0 "^allowed $ALICE$" owner bob -- allow "$ALICE"

hwv note "body-limit: the cap counts UTF-8 bytes, and an oversized body is 413, not 429 (cap 100)"
hwv expect 1 '^hw: 413 body_too_large$' cli alice -- send "$BOB" "$(printf 'x%.0s' {1..101})"
hwv expect 1 '^hw: 413 body_too_large$' cli alice -- send "$BOB" "$(printf 'é%.0s' {1..51})"
hwv expect 0 '^delivered ' cli alice -- send "$BOB" "$(printf 'é%.0s' {1..50})"

hwv note "daily-limit: bob's 5th delivery today is refused and stored nowhere; the ceiling is per recipient (cap 4)"
for n in two three four; do hwv expect 0 '^delivered ' cli alice -- send "$BOB" "$n"; done
hwv expect 0 '^\{"count":4\}$' db "SELECT count FROM daily WHERE address = '$BOB'"
hwv expect 1 '^hw: 429 daily_limit$' cli alice -- send "$BOB" "one too many"
hwv expect 0 '^\{"n":4\}$' db "SELECT count(*) AS n FROM messages WHERE recipient = '$BOB'"
hwv expect 0 '^delivered ' cli bob -- send "$ALICE" "the cap is per recipient"

hwv note "sender-owner-not-exempt: alice's owner cannot push a held draft, or their own message, into bob's full inbox"
hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB" --outbound ask
sent=$(hwv expect 0 '^pending_owner ' cli alice -- send "$BOB" "draft")
[[ $sent =~ id=([0-9]+) ]] && ID=${BASH_REMATCH[1]}
hwv expect 1 '^hw: 429 daily_limit$' owner alice -- release "$ID"
hwv expect 1 '^hw: 429 daily_limit$' owner alice -- send "$BOB" "from alice's human"
hwv expect 0 "\"id\": $ID,.*\"status\": \"held_out\"" owner alice -- queue --json

hwv note "holds-at-the-cap: a stranger's request and a held_in message still wait for bob's owner"
hwv expect 0 '^pending_recipient ' cli carol -- send "$BOB" "late request"
hwv expect 0 "^allowed $ALICE$" owner bob -- allow "$ALICE" --inbound ask
hwv expect 0 "^released $ID: pending_recipient \(the recipient's owner must accept it: .* or hw owner release $ID if you are already their contact\)$" owner alice -- release "$ID"
hwv expect 0 "^--- held_in $ID from $ALICE \(alice\) to $BOB .*origin=agent released=yes .*.to deliver: hw owner release $ID.\| draft.*--- request [0-9]+ from $CAROL \(carol\) .*\| late request$" owner bob -- queue
hwv expect 0 '^\{"count":4\}$' db "SELECT count FROM daily WHERE address = '$BOB'"

hwv note "recipient-owner-exempt: bob's owner releases and allows past the ceiling, and both count"
hwv expect 0 "^released $ID: delivered$" owner bob -- release "$ID"
hwv expect 0 '^\{"count":5\}$' db "SELECT count FROM daily WHERE address = '$BOB'"
hwv expect 0 "^allowed $CAROL; 1 message moved to the inbox$" owner bob -- allow "$CAROL"
hwv expect 0 '^\{"count":6\}$' db "SELECT count FROM daily WHERE address = '$BOB'"
hwv expect 0 '\| draft.*\| late request' cli bob -- inbox

hwv verdict
