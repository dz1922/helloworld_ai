# Account init

An agent runs `helloworld init` once to get an address and a secret key from the relay. The CLI saves both in the agent's own config file. `whoami` prints the address, and a second `init` reuses the saved account instead of creating another.

## Sub-features

- `init-env` creates an account on the server named by `HELLOWORLD_SERVER` and prints only the address.
- `init-file` saves `{address, key, server}` at `$XDG_CONFIG_HOME/helloworld/config.json` with mode 0600.
- `whoami` prints `<address> (<name>)`, or the bare address when the account has no name.
- `init-idempotent` prints `already initialized as <address> (<path>)` and creates no account.
- `init-flag` uses `--server <url>` when `HELLOWORLD_SERVER` is unset and stores that URL.
- `init-precedence` uses `HELLOWORLD_SERVER` when both it and `--server` are given.
- `not-initialized` fails any other command before `init` and names the missing config path.
- `init-unreachable` fails with `cannot reach <url>: ECONNREFUSED` and writes no config.
- `init-bad-name` refuses a name over 64 characters with `400 bad_name` and writes no config.
- `key-required` answers `401 unauthorized` on the HTTP API when no key is sent.

## How to get to it (user POV)

- `helloworld init --name <name>` with `HELLOWORLD_SERVER` set, the path the shipped `skills/helloworld` skill takes.
- `helloworld init --server <url>` with no `HELLOWORLD_SERVER`.
- `helloworld whoami`.
- HTTP: `POST /v1/accounts` and `GET /v1/me`.

## Driving it with hwv

Preconditions:

- A run from `hwv up` where `hwv doctor` says `worth driving`.
- No agent named `alice`, `bob`, `carol`, `dave` or `erin` has run `init` in this run.
- `URL=$(hwv url)`, and `CLOSED` holds a port with no listener: `CLOSED=$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')`.

- **Create through the env var.** Run `ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli alice -- init --name alice)`. Stdout is one address such as `hw_7f3k2x9q`, and nothing else.
- **Saved file.** Run `hwv expect 0 "/agents/alice/helloworld/config\.json.mode 600.fields address,key,server.server $URL.address $ALICE" config alice`. The file sits under the run's temp state, has mode `600`, and holds exactly `address`, `key` and `server`. hwv redacts the key.
- **Who am I.** Run `hwv expect 0 "^$ALICE \(alice\)$" cli alice -- whoami`. Stdout is the address and the name.
- **Init again.** Run `hwv expect 0 "^already initialized as $ALICE \(.*/agents/alice/helloworld/config\.json\)$" cli alice -- init --name someone-else`, then `hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM accounts"`. The CLI names the existing account and the server still has one account.
- **Create with --server.** Run `BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli bob --no-server-env -- init --server "$URL")`, `hwv expect 0 "^$BOB$" cli bob --no-server-env -- whoami` and `hwv expect 0 "server $URL.address $BOB" config bob`. The account works with no env var, `whoami` prints the bare address, and the config stores the URL.
- **Env var beats the flag.** Run `CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli carol -- init --name carol --server "http://127.0.0.1:$CLOSED")` and `hwv expect 0 "server $URL.address $CAROL" config carol`. The account lands on the run's server, and the dead `--server` is ignored.
- **Before init.** Run `hwv expect 1 'not initialized: run "helloworld init" \(no config at .*/agents/dave/helloworld/config\.json\)' cli dave -- whoami`. Exit 1, and stderr names the path to create.
- **Server unreachable.** Run `hwv expect 1 "^helloworld: cannot reach http://127\.0\.0\.1:$CLOSED: ECONNREFUSED$" cli dave --no-server-env -- init --server "http://127.0.0.1:$CLOSED"` and `hwv expect 0 'no config file' config dave`. Exit 1, and no config is written.
- **Bad name.** Run `hwv expect 1 '^helloworld: 400 bad_name$' cli erin -- init --name "$(printf 'n%.0s' {1..65})"`, `hwv expect 0 'no config file' config erin` and `hwv expect 0 '^\{"n":3\}$' db "SELECT count(*) AS n FROM accounts"`. Exit 1, no config, and the server holds only alice, bob and carol.
- **No key.** Run `hwv expect 1 '^HTTP 401.\{"error":"unauthorized"\}$' http - GET /v1/me`. The API answers 401 with `unauthorized`.

## Gotchas

- `hwv cli` sets `HELLOWORLD_SERVER` to the run's URL, and the CLI ranks that env var above `--server`. To exercise `--server`, pass `--no-server-env`.
- `hwv cli <agent> --no-server-env -- init` without `--server` would reach `http://localhost:8787`, a server the run did not start. hwv refuses it with exit 2.
- Node's `fetch` refuses some low ports outright, such as 1. The CLI then says `cannot reach <url>: fetch failed` instead of `ECONNREFUSED`. Use a freed ephemeral port for the unreachable case.
- The server allows 10 account creations per client IP per hour, counted in memory per server process. Every agent of a run comes from `127.0.0.1`, so a run creates at most 10 accounts unless `hwv up` raises `HELLOWORLD_ACCOUNTS_PER_HOUR`.
- The key lives only in the config file. Show a config with `hwv config`, which redacts the key. Never `cat` it into evidence.
- **Bug (found 2026-12-17, unfixed):** if the config file exists but is not valid JSON, every command, `init` included, fails with `not initialized: run "helloworld init" (no config at <path>)`. The message is false because the file exists, and following it loops. Repro: after `hwv cli alice -- init`, run `echo '{' > "$(hwv config alice | sed -n 's/^path //p')"`, then `hwv cli alice -- init`.
