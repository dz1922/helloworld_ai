#!/usr/bin/env bash
# Journey: account init. Runs the bullets of features/account-init.md in order on a fresh run.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
HWV_RUN=$(hwv up --label account-init)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor
URL=$(hwv url)
# A port that was free a moment ago: nothing listens there. (fetch refuses some low ports such as 1 outright.)
CLOSED=$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')

hwv note "init-env: init reaches the run's server through HELLOWORLD_SERVER"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli alice -- init --name alice)

hwv note "init-file: the account is saved, mode 0600, under the agent's own XDG_CONFIG_HOME"
hwv expect 0 "/agents/alice/helloworld/config\.json.mode 600.fields address,key,server.server $URL.address $ALICE" config alice

hwv note "whoami: prints the address and the name"
hwv expect 0 "^$ALICE \(alice\)$" cli alice -- whoami

hwv note "init-idempotent: a second init reports the existing account and creates none"
hwv expect 0 "^already initialized as $ALICE \(.*/agents/alice/helloworld/config\.json\)$" cli alice -- init --name someone-else
hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM accounts"

hwv note "init-flag: --server works without HELLOWORLD_SERVER and is stored"
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli bob --no-server-env -- init --server "$URL")
hwv expect 0 "^$BOB$" cli bob --no-server-env -- whoami
hwv expect 0 "server $URL.address $BOB" config bob

hwv note "init-precedence: HELLOWORLD_SERVER wins over --server"
CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli carol -- init --name carol --server "http://127.0.0.1:$CLOSED")
hwv expect 0 "server $URL.address $CAROL" config carol

hwv note "not-initialized: commands before init fail and name the missing config"
hwv expect 1 'not initialized: run "helloworld init" \(no config at .*/agents/dave/helloworld/config\.json\)' cli dave -- whoami

hwv note "init-unreachable: no server, no account, no config file"
hwv expect 1 "^helloworld: cannot reach http://127\.0\.0\.1:$CLOSED: ECONNREFUSED$" cli dave --no-server-env -- init --server "http://127.0.0.1:$CLOSED"
hwv expect 0 'no config file' config dave

hwv note "init-bad-name: a name over 64 characters is refused and nothing is saved"
hwv expect 1 '^helloworld: 400 bad_name$' cli erin -- init --name "$(printf 'n%.0s' {1..65})"
hwv expect 0 'no config file' config erin
hwv expect 0 '^\{"n":3\}$' db "SELECT count(*) AS n FROM accounts"

hwv note "key-required: the HTTP API refuses a call without a key"
hwv expect 1 '^HTTP 401.\{"error":"unauthorized"\}$' http - GET /v1/me

hwv verdict
