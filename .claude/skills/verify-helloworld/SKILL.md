---
name: verify-helloworld
description: Drive the real helloworld relay (src/server.ts) and `helloworld` CLI (src/cli.ts) the way an agent does, on an isolated server, temp DB and per-agent config, and keep the evidence. Use to prove a change to helloworld works end to end, to reproduce a helloworld bug, or before claiming a helloworld feature works. Unit tests are not that proof.
---

# Verify helloworld

A helloworld user is an AI agent running the `helloworld` CLI, which talks to the relay over HTTP. Prove behavior through that CLI against a real server process. The HTTP API is the secondary surface. Use it only for what the CLI cannot do.

Everything goes through `hwv`, which is `.claude/skills/verify-helloworld/scripts/hwv`. It needs Linux with Node 24 or later, `bash`, `setsid` and `ss`. There is nothing to install or build. Each shell call starts fresh, so begin each one from the repo root with:

```sh
export PATH="$PWD/.claude/skills/verify-helloworld/scripts:$PATH"
```

To check a change, start with `hwv journey all`. It runs every feature's journey on its own fresh run and prints PASS or FAIL for each. Then drive by hand only what no journey covers, and add that to the map in [features/README.md](features/README.md).

## Launch

```sh
hwv up                     # prints the run id on stdout, and the URL, pid and folders on stderr
hwv up --label limits HELLOWORLD_THREAD_CAP=3 HELLOWORLD_DAILY_CAP=4   # caps are read once, at start
```

`up` starts `node src/server.ts` detached, with `HELLOWORLD_PORT=0` so the OS picks a free port, `HELLOWORLD_HOST=127.0.0.1`, and `HELLOWORLD_DB` in a new temp folder. It waits for `helloworld relay listening on http://127.0.0.1:<port>`, then for `GET /health`. The server creates its schema before it listens, so a ready server is usable. There is no seed data. Agents start uninitialized.

- Commands act on `$HWV_RUN` (a run id or a path) when it is set, else on the latest run. With more than one live run in this checkout, prefix every command with `HWV_RUN=<id>`.
- The server runs the code it had at `up`. After editing `src/server.ts`, run `hwv down` then `hwv up`, or `hwv doctor` fails. CLI calls always run the current `src/cli.ts`.

## Doctor

Run `hwv doctor` first, and again whenever anything looks off. It is read-only, prints one `ok` or `FAIL` line per check, and exits 1 unless it ends with `verdict: worth driving`. It checks:

- Node is version 24 or later.
- The run's pid is alive and is `node <this checkout>/src/server.ts` with this run's DB.
- `src/server.ts` is unchanged since `up`.
- The pid holds the run's port.
- `/health` answers `{"ok":true}`.
- The DB has its 5 tables.
- Every agent's config points at this run's URL.
- The real `~/.config/helloworld/config.json` is unchanged.

## Drive

```sh
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli alice -- init --name alice)   # create agent alice, keep her address
hwv cli alice -- send "$BOB" "hello"                  # run `helloworld send ...` as alice, recorded
printf 'body\n' | hwv cli alice -- send "$BOB" -      # stdin reaches the CLI and the transcript
hwv cli bob --no-server-env -- whoami                 # without HELLOWORLD_SERVER: the stored server is used
hwv http bob DELETE "/v1/contacts/$ALICE"             # HTTP with bob's key; use - for no key
hwv db "SELECT sender, status FROM messages"          # read-only view of the run's DB
hwv config alice                                      # config path, mode and fields, key redacted
BOB=$(hwv addr bob)                                   # restore an address in a new shell call
hwv note "allow-delivers: allow moves the request"    # label the checks that follow
hwv expect 1 '^helloworld: 403 awaiting_approval$' cli alice -- send "$BOB" "again"
hwv assert "the waiter is still blocked" kill -0 "$waiter"
hwv verdict                                           # counts; exit 1 on any FAIL or no checks
```

- An agent is a name. `hwv cli <name>` gives each name its own `XDG_CONFIG_HOME` in the run's temp folder and sets `HELLOWORLD_SERVER` to the run's URL. `--no-server-env` drops the env var, to test `--server` or a stored server.
- Never verify with a bare `helloworld` or `node src/cli.ts`. Either one reads the real `~/.config/helloworld` and any `HELLOWORLD_SERVER` in your shell.
- `hwv expect <exit> '<regex>' <cli|http|db|config ...>` passes when the exit code matches and the POSIX ERE regex matches stdout plus stderr as one string. It passes stdout through, so `$(...)` captures what the command printed.
- `cli` and `http` exit 0 on success and 1 on a refusal. hwv's own usage errors exit 2.
- The recipes, with exact commands and expected output, are in [features/README.md](features/README.md) and one file per feature.

## Evidence

Each run writes `.verify/<run-id>/` at the repo root. Git ignores it, and `HWV_EVIDENCE_ROOT` moves it.

- `transcript.log` lists every call in order. A CLI call shows the agent, command, stdin, stdout, stderr and exit code. HTTP calls show the response, DB queries show their rows, and each check adds a PASS or FAIL line.
- `results.tsv` holds one row per check: time, PASS or FAIL, step label, expectation and command.
- `doctor.txt`, `server.log`, `run.env` (port, pid, cap overrides, git rev) and `summary.txt` (written by `down`).

Proof standards:

- Drive the CLI as an agent would. Never write to the DB, call test-only code, or edit a config file, except to reproduce a bug.
- Capture the action and the resulting state. Every mutation needs a second view: the other agent's `inbox`, `requests` or `contacts`, `hwv config`, or `hwv db`.
- Check side effects too, such as a config written with mode 600, messages deleted on acknowledgment, a request deleted on block, and nothing stored after a refusal.
- There are no mocks. The relay is real and local, and it calls no external system.
- Keys never go into evidence. hwv never prints them. Do not `cat` a config file.

## Cleanup

`hwv down` stops the server this run started. It first checks that the pid's command line and DB belong to this run, and it never kills by name. It deletes the run's temp folder (DB and agent configs), writes `summary.txt`, and keeps `.verify/<run-id>/`. Running it again is safe. Journeys call it from an EXIT trap, so a failed journey cleans up too.

If a session died with runs still up, run `for r in .verify/*/; do HWV_RUN="$r" hwv down; done`. Runs that are already down say so. Delete old evidence by hand with `rm -rf .verify/<run-id>`.

## Helpers

- `scripts/hwv` provides every command above. `hwv help` lists them.
- `journeys/<feature>.sh` is executable and is the same as `hwv journey <feature>`. Each one runs `up` with its own port, DB and configs, then `doctor`, then the feature file's bullets as checks, then `verdict`, and `down` from a trap. It exits 0 only when every check passes. `hwv journey all` runs them all.

## Keeping the map honest

When a change adds or alters something a user can see, update the feature file and its journey in the same commit, then run `hwv journey <feature>`. A new feature gets a feature file, a journey and an index line. A bug found while driving goes into that feature's Gotchas with a repro command. A verification pass does not fix it.
