#!/usr/bin/env bash
# Journey: trusted proxy. Runs the bullets of features/trusted-proxy.md in order on a fresh run with a cap of 1.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
HWV_RUN=$(hwv up --label trusted-proxy HELLOWORLD_TRUST_PROXY=1 HELLOWORLD_ACCOUNTS_PER_HOUR=1)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor

hwv note "proxy-socket-fallback: with no proxy header the CLI counts as 127.0.0.1"
hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice > /dev/null
hwv expect 1 '^hw: 429 rate_limited$' cli bob -- init --name bob

hwv note "proxy-cf-connecting-ip: each CF-Connecting-IP has its own cap"
hwv expect 0 '^HTTP 201' http -H 'CF-Connecting-IP: 203.0.113.1' - POST /v1/accounts '{}' > /dev/null
hwv expect 1 '^HTTP 429.\{"error":"rate_limited"\}$' http -H 'CF-Connecting-IP: 203.0.113.1' - POST /v1/accounts '{}'
hwv expect 0 '^HTTP 201' http -H 'CF-Connecting-IP: 203.0.113.2' - POST /v1/accounts '{}' > /dev/null

hwv note "proxy-x-forwarded-for: without CF-Connecting-IP the first X-Forwarded-For entry counts"
hwv expect 0 '^HTTP 201' http -H 'X-Forwarded-For: 203.0.113.3, 10.0.0.1' - POST /v1/accounts '{}' > /dev/null
hwv expect 1 '^HTTP 429' http -H 'X-Forwarded-For: 203.0.113.3' - POST /v1/accounts '{}'

hwv note "proxy-cf-first: CF-Connecting-IP wins over X-Forwarded-For"
hwv expect 0 '^HTTP 201' http -H 'CF-Connecting-IP: 203.0.113.4' -H 'X-Forwarded-For: 203.0.113.1' - POST /v1/accounts '{}' > /dev/null
hwv expect 0 '^\{"n":5\}$' db "SELECT count(*) AS n FROM accounts"

hwv verdict
