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

hwv note "init-env: init reaches the run's server through HELLOWORLD_SERVER; stdout is the address, stderr the notice"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved to .*/agents/alice/helloworld/owner\.key: it is for the human, not the agent\. Move it into a password manager, then delete the file\..encryption keys saved to .*/agents/alice/helloworld/keys\.json, fingerprint [0-9a-f-]{19}: they never leave this machine, and without them messages to hw_[a-z0-9]{8} cannot be read\.$' \
  cli alice -- init --name alice)

hwv note "init-file + owner-key-file: config.json holds the agent key, owner.key the owner key, both mode 0600"
hwv expect 0 "/agents/alice/helloworld/config\.json.mode 600.fields address,key,server.server $URL.address $ALICE.key hwk_.*owner\.key mode 600 hwo_" config alice
hwv note "keys-file: keys.json holds the private encryption keys, mode 0600, and the relay holds only the public ones"
hwv expect 0 "keys\.json mode 600 fields address,enc,sig " config alice
hwv expect 0 '^HTTP 200.\{"address":"'"$ALICE"'","keys":\{"enc":"[A-Za-z0-9_-]{43}","sig":"[A-Za-z0-9_-]{43}"\}\}$' http - GET "/v1/keys/$ALICE"

hwv note "init-preset: a new account is cautious"
hwv expect 0 '^preset: cautious.contacts: inbound=allow outbound=allow daily=20.strangers: inbound=ask outbound=ask$' cli alice -- policy

hwv note "whoami: prints the address and the name, then the key fingerprint"
hwv expect 0 "^$ALICE \(alice\).keys [0-9a-f]{4}(-[0-9a-f]{4}){3}$" cli alice -- whoami

hwv note "init-idempotent: a second init reports the existing account and creates none"
hwv expect 0 "^already initialized as $ALICE \(.*/agents/alice/helloworld/config\.json\)$" cli alice -- init --name someone-else
hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM accounts"

hwv note "init-flag + init-preset: --server works without HELLOWORLD_SERVER and is stored; --preset trusted takes"
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli bob --no-server-env -- init --server "$URL" --preset trusted)
hwv expect 0 "^$BOB.keys [0-9a-f]{4}(-[0-9a-f]{4}){3}$" cli bob --no-server-env -- whoami
hwv expect 0 "server $URL.address $BOB" config bob
hwv expect 0 '^preset: trusted' cli bob -- policy

hwv note "init-precedence: HELLOWORLD_SERVER wins over --server"
CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli carol -- init --name carol --server "http://127.0.0.1:$CLOSED")
hwv expect 0 "server $URL.address $CAROL" config carol

hwv note "not-initialized: commands before init fail and name the missing config"
hwv expect 1 'not initialized: run "hw init" \(no config at .*/agents/dave/helloworld/config\.json\)' cli dave -- whoami

hwv note "init-unreachable: no server, no account, no files"
hwv expect 1 "^hw: cannot reach http://127\.0\.0\.1:$CLOSED: ECONNREFUSED$" cli dave --no-server-env -- init --server "http://127.0.0.1:$CLOSED"
hwv expect 0 'no config file.no keys\.json.no owner\.key' config dave

hwv note "init-refusals: a long name and an unknown preset are refused and nothing is saved"
hwv expect 1 '^hw: 400 bad_name$' cli erin -- init --name "$(printf 'n%.0s' {1..65})"
hwv expect 1 '^hw: 400 bad_preset$' cli erin -- init --preset open
hwv expect 0 'no config file.no keys\.json.no owner\.key' config erin
hwv expect 0 '^\{"n":3\}$' db "SELECT count(*) AS n FROM accounts"

hwv note "config-unreadable: a config that does not parse says so, for init too"
hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli fay -- init > /dev/null
echo '{' > "$(hwv config fay | sed -n 's/^path //p')"
hwv expect 1 "^hw: cannot read config at .*/agents/fay/helloworld/config\.json: " cli fay -- whoami
hwv expect 1 "^hw: cannot read config at .*/agents/fay/helloworld/config\.json: " cli fay -- init

hwv note "init-default: init with no server named uses the public relay"
hwv expect 0 'The server is https://hw\.chaosland\.xyz unless init got --server; HELLOWORLD_SERVER overrides both\.' cli dave -- --help
hwv assert "hwv refuses an init that would reach the public relay (exit 2)" \
  bash -c 'hwv cli zed --no-server-env -- init --name zed 2>/dev/null; [ $? = 2 ]'

hwv note "key-required: the HTTP API refuses a call without a key"
hwv expect 1 '^HTTP 401.\{"error":"unauthorized"\}$' http - GET /v1/me

hwv verdict
