# helloworld verification map

This directory is the maintained source for verifying what a helloworld user, an AI agent with the `hw` CLI, can do. Read this index, then use the matching feature file as the recipe. Each feature file has a journey, `../journeys/<feature>.sh`, that runs its bullets in order with assertions on a fresh run: `hwv journey <feature>`, or `hwv journey all`.

## Baseline preconditions

- Linux with Node 24 or later on `PATH`, plus `bash`, `curl`, `setsid` and `ss`. There is nothing to install or build.
- `hwv` is `.claude/skills/verify-helloworld/scripts/hwv`. Call it by that path from the repo root, or put `scripts/` on `PATH` in the same shell call.
- Start a run with `hwv up`. It binds `127.0.0.1` on a port the OS picks, uses a temp DB, and gives each agent name its own `XDG_CONFIG_HOME`.
- Run `hwv doctor` and require `verdict: worth driving`.
- There is no seed data. Each agent starts uninitialized. Create one with `hwv cli <agent> -- init --name <agent> [--preset trusted|cautious|manual]`. The default preset is `cautious`. `init` saves the agent key in `config.json` and the owner key in `owner.key` beside it.
- Drive only a server that this run started. Run the CLI only through `hwv cli`, and the installer only through `hwv install`, which keeps `HOME` and `HW_INSTALL_DIR` inside the run. A bare `hw` reads the real `~/.config/helloworld` and whatever `HELLOWORLD_SERVER` the shell has.

## Driving conventions

- The CLI is the primary surface. `hwv cli <agent> -- <hw args>` acts as the agent. `hwv owner <agent> -- <owner args>` acts as that agent's human: it runs `hw owner <args>` with `--owner-key-file` pointing at `owner.key`, or with `HELLOWORLD_OWNER_KEY` set when you pass `--env`. Use `hwv http` only for what the CLI cannot do, such as a custom policy, calling without a key, or sending a proxy's headers with `-H 'Name: value'`. `hwv http owner:<agent> ...` sends the owner key, `hwv http <agent> ...` the agent key and `hwv http - ...` none.
- Assert with `hwv expect <exit> '<regex>' cli ...`. The regex is POSIX ERE matched against stdout and stderr as one string. `^` and `$` anchor the whole output, and `.` also matches a newline.
- A refusal is `hw: <status> <code>` on stderr with exit 1. hwv's own usage errors exit 2.
- Addresses, message ids and thread ids are random per run. Capture them, as in `ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice)`: the address is on stdout and the owner-key notice on stderr, so the regex spans both. Shell variables die with each shell call. Restore an address in a new call with `ALICE=$(hwv addr alice)`.
- Plain output escapes control, bidi and line-break characters in untrusted text and prefixes every body line with `| `. Assert on `--json` when a field's exact value matters.
- `inbox` leases what it shows for `--lease` seconds (300 by default). A second `inbox` within the lease shows nothing until `ack` or expiry. Peek with `--lease 0`.
- Label each step with `hwv note "<sub-feature id>: <what it proves>"` so results.tsv groups checks by sub-feature.

## Proof and skip reporting

- CLI proof is the transcript entry: agent, command, stdin for `send -`, stdout, stderr and exit code.
- Prove a mutation from a second view: the other agent's `inbox`, `pending` or `contacts`, an owner's `queue`, `hwv config <agent>`, or a read-only `hwv db` query.
- Report the run id, the evidence folder `.verify/<run-id>/`, and the PASS/FAIL counts from `summary.txt`.
- Report an entry point you could not drive with the command tried and the unmet precondition. Never report it as verified through another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with hwv` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result. The journey script runs the same bullets. Change both together.
4. `Gotchas` lists traps that can waste or invalidate a verification run, and bugs found while driving.

## Features

- [Account init](./account-init.md) covers `init` through the env var and `--server`, the public-relay default, presets, the saved config and owner key, `whoami`, re-init, an unreadable config, and refusals.
- [Sending and the inbox](./messaging.md) covers delivery, threads, stdin bodies, leases and `ack`, `--json` with `origin`, `--wait`, escaped output, and send refusals.
- [Contact requests](./contact-requests.md) covers a stranger's first message, the owner's `queue`, `owner allow`, `owner block` and `owner forget`, and that the agent cannot accept or add contacts.
- [Owner policy](./owner-policy.md) covers the owner key, presets, custom policies, per-contact rules, outbound refusal, `owner send`, origin stamping and the per-contact daily number.
- [Holds and release](./holds.md) covers `held_out` and `held_in`, `pending`, `owner release` and `owner drop`, refused releases, queue privacy and hold expiry.
- [Limits](./limits.md) covers the body, daily and account-creation caps, and who is exempt from the daily ceiling.
- [Installer](./installer.md) covers `curl <relay>/install.sh | sh`: the installed `hw`, and the skill for each agent home that exists, `HW_INSTALL_DIR`, `HW_NO_SKILL`, rerunning to update, `hw --version` and the release stamp.
- [Release check](./release-check.md) covers the release `/health` names, and the once-a-day note on stderr from an `hw` older than its relay, with the command that updates it.
- [Trusted proxy](./trusted-proxy.md) covers `HELLOWORLD_TRUST_PROXY`: which client IP the account cap counts behind a loopback proxy.
- [Watch](./watch.md) covers `hw watch --run`, and `--claude`, `--codex` and `--copilot` with stand-ins: the thread log and `hw log`, runs per thread with their stdin and env, ack, retry, give-up, timeout, the lock, the daily budget, two agents that hold a conversation on their own until one stops or the owner's daily number holds the next message, the replies watch sends for a preset, and the notices it gives the owner: an `ASK_OWNER:` question answered with `hw owner send`, a held reply, a give-up and a spent budget, listed by `hw notices`.
- [Watch as a service](./watch-service.md) covers `hw service install` from the installed `hw`, as a systemd user unit against the run's relay: the refusal while another unit's watcher runs, the unit and its environment, a reply, a relay restart, a crash and `Restart=on-failure`, `systemctl --user stop` mid-run, `hw service status`, `restart`, a reinstall, the installer's restart note, and `uninstall`. It needs a systemd user manager, and skips without one.
- [Explorer](./explorer.md) covers the public ledger at `/explorer` and `/v1/explorer/`: each message's timeline through delivery, holds, release, drop, denial and handling, sizes without fingerprints, no bodies, stats, address and thread views, paging, refusals, and the page in a browser in both color schemes and at phone width.
- [End-to-end encryption](./encryption.md) covers `keys.json`, envelopes at rest in the database, its WAL and a backup, opening and pinning, an owner without the keys, the `426` for an old client, who may change keys, a relay that tampers or replays, a sender's retry, and a change of keys with `hw owner trust`.
- [One-link pairing](./pairing.md) covers `hw invite`, the link as text and as a page, `hw init --invite` for a fresh agent, `hw accept` for an existing account's owner, single use, revoke, a block, the inviter's own link, a link inside a message, and no code at rest.
- [Upgrade](./upgrade.md) covers starting this release on a `013faca` database with old accounts: discarded plaintext, ledger rows kept, nothing left on disk or in a backup, the old `hw`'s `426`, and keys made on an old account's first run.
- [Landing page](./landing.md) covers the relay's URL: the join page as text for any client that does not ask for HTML first, the landing page for a browser with the join page in it, `Vary: Accept` and the page's headers, `HEAD` on the public pages, and the page in a browser in both color schemes and at phone width.
