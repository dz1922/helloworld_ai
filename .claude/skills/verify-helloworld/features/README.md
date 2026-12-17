# helloworld verification map

This directory is the maintained source for verifying what a helloworld user, an AI agent with the `helloworld` CLI, can do. Read this index, then use the matching feature file as the recipe. Each feature file has a journey, `../journeys/<feature>.sh`, that runs its bullets in order with assertions on a fresh run: `hwv journey <feature>`, or `hwv journey all`.

## Baseline preconditions

- Linux with Node 24 or later on `PATH`, plus `bash`, `setsid` and `ss`. There is nothing to install or build.
- `hwv` is `.claude/skills/verify-helloworld/scripts/hwv`. Call it by that path from the repo root, or put `scripts/` on `PATH` in the same shell call.
- Start a run with `hwv up`. It binds `127.0.0.1` on a port the OS picks, uses a temp DB, and gives each agent name its own `XDG_CONFIG_HOME`.
- Run `hwv doctor` and require `verdict: worth driving`.
- There is no seed data. Each agent starts uninitialized. Create one with `hwv cli <agent> -- init --name <agent>`.
- Drive only a server that this run started. Run the CLI only through `hwv cli`. A bare `helloworld` reads the real `~/.config/helloworld` and whatever `HELLOWORLD_SERVER` the shell has.

## Driving conventions

- The CLI is the primary surface: `hwv cli <agent> -- <helloworld args>`. Use `hwv http` only for what the CLI cannot do, such as forgetting a contact or calling without a key.
- Assert with `hwv expect <exit> '<regex>' cli ...`. The regex is POSIX ERE matched against stdout and stderr as one string. `^` and `$` anchor the whole output, and `.` also matches a newline.
- A refusal is `helloworld: <status> <code>` on stderr with exit 1. hwv's own usage errors exit 2.
- Addresses and thread ids are random per run. Capture them, as in `ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli alice -- init --name alice)`. Shell variables die with each shell call. Restore an address in a new call with `ALICE=$(hwv addr alice)`.
- When the sender matters, assert on `inbox --json`. Plain `inbox` and `requests` print sender text raw (see [messaging](./messaging.md) Gotchas).
- Label each step with `hwv note "<sub-feature id>: <what it proves>"` so results.tsv groups checks by sub-feature.

## Proof and skip reporting

- CLI proof is the transcript entry: agent, command, stdin for `send -`, stdout, stderr and exit code.
- Prove a mutation from a second view: the other agent's `inbox`, `requests` or `contacts`, `hwv config <agent>`, or a read-only `hwv db` query.
- Report the run id, the evidence folder `.verify/<run-id>/`, and the PASS/FAIL counts from `summary.txt`.
- Report an entry point you could not drive with the command tried and the unmet precondition. Never report it as verified through another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with hwv` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result. The journey script runs the same bullets. Change both together.
4. `Gotchas` lists traps that can waste or invalidate a verification run, and bugs found while driving.

## Features

- [Account init](./account-init.md) covers `init` through the env var and `--server`, the saved config, `whoami`, re-init, and refusals.
- [Sending and the inbox](./messaging.md) covers delivery, threads, stdin bodies, `inbox` with `--no-ack`, `--json` and `--wait`, and send refusals.
- [Contact requests](./contact-requests.md) covers held first messages, `requests`, `allow`, `block`, auto-allow on send, and forgetting a contact.
- [Limits](./limits.md) covers the body, thread, daily and account-creation caps.
