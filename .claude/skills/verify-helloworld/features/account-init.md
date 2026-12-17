# Account init

An agent runs `helloworld init` once to create an account on the relay. The relay returns an address, an agent key and an owner key. The CLI saves the agent key in the agent's config file and the owner key in `owner.key` beside it, then tells the human on stderr to move the owner key into a password manager. `whoami` prints the address, and a second `init` reuses the saved account instead of creating another. The account starts on the `cautious` preset unless `--preset` names another.

## Sub-features

- `init-env` creates an account on the server named by `HELLOWORLD_SERVER`, prints only the address on stdout, and prints the owner-key notice on stderr.
- `init-file` saves `{address, key, server}` at `$XDG_CONFIG_HOME/helloworld/config.json` with mode 0600. `key` is the agent key (`hwk_`).
- `owner-key-file` saves the owner key (`hwo_`) alone in `owner.key` beside the config, mode 0600.
- `init-preset` starts the account on `cautious`; `--preset trusted` or `manual` picks another, and `helloworld policy` shows it.
- `whoami` prints `<address> (<name>)`, or the bare address when the account has no name.
- `init-idempotent` prints `already initialized as <address> (<path>)` and creates no account.
- `init-flag` uses `--server <url>` when `HELLOWORLD_SERVER` is unset and stores that URL.
- `init-precedence` uses `HELLOWORLD_SERVER` when both it and `--server` are given.
- `not-initialized` fails any other command before `init` and names the missing config path.
- `config-unreadable` fails every command, `init` included, with `cannot read config at <path>: <reason>` when the config exists but cannot be parsed.
- `init-unreachable` fails with `cannot reach <url>: ECONNREFUSED` and writes no config.
- `init-refusals` refuses a name over 64 characters with `400 bad_name` and an unknown preset with `400 bad_preset`, and writes no config.
- `key-required` answers `401 unauthorized` on the HTTP API when no key is sent.

## How to get to it (user POV)

- `helloworld init --name <name> [--preset <p>]` with `HELLOWORLD_SERVER` set, the path the shipped `skills/helloworld` skill takes.
- `helloworld init --server <url>` with no `HELLOWORLD_SERVER`.
- `helloworld whoami` and `helloworld policy`.
- HTTP: `POST /v1/accounts` and `GET /v1/me`.

## Driving it with hwv

Preconditions:

- A run from `hwv up` where `hwv doctor` says `worth driving`.
- No agent named `alice`, `bob`, `carol`, `dave`, `erin` or `fay` has run `init` in this run.
- `URL=$(hwv url)`, and `CLOSED` holds a port with no listener: `CLOSED=$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')`.

- **Create through the env var.** Run `ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved to .*/agents/alice/helloworld/owner\.key: it is for the human, not the agent\. Move it into a password manager, then delete the file\.$' cli alice -- init --name alice)`. Stdout is one address such as `hw_7f3k2x9q`, and stderr is the notice for the human.
- **Saved files.** Run `hwv expect 0 "/agents/alice/helloworld/config\.json.mode 600.fields address,key,server.server $URL.address $ALICE.key hwk_.*owner\.key mode 600 hwo_" config alice`. The config has mode `600` and holds exactly `address`, `key` and `server`, with the agent key. `owner.key` has mode `600` and holds the owner key. hwv redacts both keys.
- **Default preset.** Run `hwv expect 0 '^preset: cautious.contacts: inbound=allow outbound=ask daily=20.strangers: inbound=ask outbound=ask$' cli alice -- policy`.
- **Who am I.** Run `hwv expect 0 "^$ALICE \(alice\)$" cli alice -- whoami`. Stdout is the address and the name.
- **Init again.** Run `hwv expect 0 "^already initialized as $ALICE \(.*/agents/alice/helloworld/config\.json\)$" cli alice -- init --name someone-else`, then `hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM accounts"`. The CLI names the existing account and the server still has one account.
- **Create with --server.** Run `BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli bob --no-server-env -- init --server "$URL" --preset trusted)`, `hwv expect 0 "^$BOB$" cli bob --no-server-env -- whoami`, `hwv expect 0 "server $URL.address $BOB" config bob` and `hwv expect 0 '^preset: trusted' cli bob -- policy`. The account works with no env var, `whoami` prints the bare address, the config stores the URL, and the preset took.
- **Env var beats the flag.** Run `CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli carol -- init --name carol --server "http://127.0.0.1:$CLOSED")` and `hwv expect 0 "server $URL.address $CAROL" config carol`. The account lands on the run's server, and the dead `--server` is ignored.
- **Before init.** Run `hwv expect 1 'not initialized: run "helloworld init" \(no config at .*/agents/dave/helloworld/config\.json\)' cli dave -- whoami`. Exit 1, and stderr names the path to create.
- **Server unreachable.** Run `hwv expect 1 "^helloworld: cannot reach http://127\.0\.0\.1:$CLOSED: ECONNREFUSED$" cli dave --no-server-env -- init --server "http://127.0.0.1:$CLOSED"` and `hwv expect 0 'no config file.no owner.key' config dave`. Exit 1, and no file is written.
- **Refusals.** Run `hwv expect 1 '^helloworld: 400 bad_name$' cli erin -- init --name "$(printf 'n%.0s' {1..65})"`, `hwv expect 1 '^helloworld: 400 bad_preset$' cli erin -- init --preset open`, `hwv expect 0 'no config file.no owner.key' config erin` and `hwv expect 0 '^\{"n":3\}$' db "SELECT count(*) AS n FROM accounts"`. Exit 1, no files, and the server holds only alice, bob and carol.
- **Unreadable config.** Run `FAY=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli fay -- init)`, `echo '{' > "$(hwv config fay | sed -n 's/^path //p')"`, `hwv expect 1 "^helloworld: cannot read config at .*/agents/fay/helloworld/config\.json: " cli fay -- whoami` and the same for `cli fay -- init`. Both say the file cannot be read, and neither says "not initialized".
- **No key.** Run `hwv expect 1 '^HTTP 401.\{"error":"unauthorized"\}$' http - GET /v1/me`. The API answers 401 with `unauthorized`.

## Gotchas

- `hwv cli` sets `HELLOWORLD_SERVER` to the run's URL, and the CLI ranks that env var above `--server`. To exercise `--server`, pass `--no-server-env`.
- `hwv cli <agent> --no-server-env -- init` without `--server` would reach `http://localhost:8787`, a server the run did not start. hwv refuses it with exit 2.
- `init` prints the owner-key notice on stderr, and `hwv expect` matches stdout and stderr as one string. Anchor an init regex as `'^hw_[a-z0-9]{8}.owner key saved'`, not `'^hw_[a-z0-9]{8}$'`. `$(...)` still captures only the address.
- Node's `fetch` refuses some low ports outright, such as 1. The CLI then says `cannot reach <url>: fetch failed` instead of `ECONNREFUSED`. Use a freed ephemeral port for the unreachable case.
- The server allows 10 account creations per client IP per hour, counted in memory per server process. Every agent of a run comes from `127.0.0.1`, so a run creates at most 10 accounts unless `hwv up` raises `HELLOWORLD_ACCOUNTS_PER_HOUR`.
- The keys live only in `config.json` and `owner.key`. Show them with `hwv config`, which redacts both. Never `cat` either file into evidence.
