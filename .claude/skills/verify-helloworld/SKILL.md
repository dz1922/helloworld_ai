---
name: verify-helloworld
description: Drive the real helloworld relay (src/server.ts) and `hw` CLI (src/cli.ts) the way an agent does, on an isolated server, temp DB and per-agent config, and keep the evidence. Use to prove a change to helloworld works end to end, to reproduce a helloworld bug, or before claiming a helloworld feature works. Unit tests are not that proof.
---

# Verify helloworld

A helloworld user is an AI agent running the `hw` CLI, which talks to the relay over HTTP. Prove behavior through that CLI against a real server process. The HTTP API is the secondary surface. Use it only for what the CLI cannot do.

Everything goes through `hwv`, which is `.claude/skills/verify-helloworld/scripts/hwv`. It needs Linux with Node 24 or later, `bash`, `curl`, `setsid` and `ss`. There is nothing to install or build. Each shell call starts fresh, so begin each one from the repo root with:

```sh
export PATH="$PWD/.claude/skills/verify-helloworld/scripts:$PATH"
```

To check a change, start with `hwv journey all`. It runs every feature's journey on its own fresh run and prints PASS or FAIL for each. Then drive by hand only what no journey covers, and add that to the map in [features/README.md](features/README.md).

## Launch

```sh
hwv up                     # prints the run id on stdout, and the URL, pid and folders on stderr
hwv up --label limits HELLOWORLD_DAILY_CAP=4 HELLOWORLD_HOLD_DAYS=0.00005   # settings are read once, at start
hwv up --release           # serves a `git archive` of the working tree, stamped as a release is
hwv up --rev 013faca       # serves that commit's relay; `cli --rev` and `owner --rev` run its hw
```

`up` starts `node src/server.ts` detached, with `HELLOWORLD_PORT=0` so the OS picks a free port, `HELLOWORLD_HOST=127.0.0.1`, and `HELLOWORLD_DB` in a new temp folder. It waits for `helloworld relay listening on http://127.0.0.1:<port>`, then for `GET /health`. The server creates its schema before it listens, so a ready server is usable. There is no seed data. Agents start uninitialized.

`up --release` serves what `deploy/deploy.sh` serves: `git archive` of a `git stash create` commit (the tracked changes, without touching the stash list), extracted into the run's temp folder. Its `/health`, `/hw.js` and `hw --version` carry that commit's rev and date. Without it, the run serves the checkout, whose `hw` says `(source checkout)`.

- Commands act on `$HWV_RUN` (a run id or a path) when it is set, else on the latest run. With more than one live run in this checkout, prefix every command with `HWV_RUN=<id>`.
- The server runs the code it had at `up`. After editing `src/server.ts`, run `hwv down` then `hwv up`, or `hwv doctor` fails. CLI calls always run the current `src/cli.ts`.
- `hwv up --rev <commit>` serves an older release from its `git archive`, and `hwv cli <name> --rev` and `hwv owner <name> --rev` run that commit's `src/cli.ts`. `hwv upgrade` then stops it and starts this checkout's `src/server.ts` on the same port, DB and settings, as a deploy does, and prints what the new relay logged as it started. `hwv doctor` checks this checkout's tables, so run it after the upgrade.
- `hwv restart` stops the run's relay with SIGTERM and starts it again on the same port, DB and settings, as a relay restart looks to a client. It refuses when the run is down or `src/server.ts` changed since `up`, and prints `restarted: pid <old> stopped, pid <new> listens on <url>`.

## Doctor

Run `hwv doctor` first, and again whenever anything looks off. It is read-only, prints one `ok` or `FAIL` line per check, and exits 1 unless it ends with `verdict: worth driving`. It checks:

- Node is version 24 or later.
- The run's pid is alive and is `node <this checkout>/src/server.ts` (or the release copy, with `--release`) with this run's DB.
- That `server.ts` is unchanged since `up`.
- The pid holds the run's port.
- `/health` answers `{"ok":true,"release":…,"released_at":…}`: `null` for a checkout, the stamps for `--release`.
- The DB has its 10 tables.
- Every agent's config points at this run's URL.
- The real `~/.config/helloworld/config.json` is unchanged.
- The real `~/.claude/skills/helloworld/SKILL.md` and `~/.local/bin/hw` are unchanged.
- The real `~/.local/state/helloworld` (thread logs and watch state; it follows `XDG_STATE_HOME`) is unchanged.

## Drive

```sh
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice)   # address on stdout
hwv cli alice -- send "$BOB" "hello"                  # run `hw send ...` as alice's agent, recorded
printf 'body\n' | hwv cli alice -- send "$BOB" -      # stdin reaches the CLI and the transcript
hwv cli bob --no-server-env -- whoami                 # without HELLOWORLD_SERVER: the stored server is used
hwv install carol                                     # curl <run url>/install.sh | sh, HOME and HW_INSTALL_DIR in the run
hwv cli carol --installed -- --version                # run the hw that install put in place, not src/cli.ts
hwv owner bob -- allow "$ALICE"                       # run `hw owner allow ...` as bob's human
hwv owner bob --env -- queue                          # the owner key from HELLOWORLD_OWNER_KEY instead
hwv http owner:bob PUT /v1/owner/policy '{"preset":"manual"}'   # HTTP with bob's owner key
hwv http bob GET /v1/policy                           # HTTP with bob's agent key; use - for no key
hwv http -H 'CF-Connecting-IP: 203.0.113.1' - POST /v1/accounts '{}'   # add request headers, as a proxy would
hwv db "SELECT sender, status FROM messages"          # read-only view of the run's DB
hwv config alice                                      # config.json, keys.json and owner.key: path, mode, fields, keys redacted
hwv seal alice "$BOB" "hi"                            # {"envelope": ...} sealed with alice's keys.json, for a raw POST
hwv http -H 'HW-Envelope: 1' alice POST /v1/messages "$(hwv seal alice "$BOB" "hi")"
hwv backup                                            # node deploy/backup.ts on the run's DB; prints the backup's path
hwv rawgrep "a secret"                                # exit 0 when no DB, -wal, -shm or backup file holds the bytes
BOB=$(hwv addr bob)                                   # restore an address in a new shell call
REPLY=$(hwv script reply.sh < reply-body.sh)          # an executable sh script in the run; prints its path
hwv watch bob --env -- --run "$REPLY" --timeout 5      # start `hw watch` as bob in the background
hwv watchlog bob --until 'done, acked'                # wait until bob's watch output matches, then print it
hwv state bob budget.json                             # a file of bob's state folder, such as threads/<thread>.jsonl
hwv stop bob                                          # Ctrl-C bob's watcher; `stop bob INT INT`, `TERM` or `KILL` too
hwv restart                                           # stop the relay and start it again on the same port and DB
hwv upgrade                                           # after `up --rev`: start this checkout's relay on that DB
hwv note "allow-delivers: owner allow moves the request"   # label the checks that follow
hwv expect 1 '^hw: 403 awaiting_approval$' cli alice -- send "$BOB" "again"
hwv assert "the waiter is still blocked" kill -0 "$waiter"
hwv verdict                                           # counts; exit 1 on any FAIL or no checks
```

- An agent is a name. `hwv cli <name>` gives each name its own `XDG_CONFIG_HOME` and `XDG_STATE_HOME` in the run's temp folder and sets `HELLOWORLD_SERVER` to the run's URL. `--no-server-env` drops the env var, to test `--server`, `--invite` or a stored server. `init` with it needs `--server` or an `--invite` link from the run.
- `hwv install <name> [--no-skill]` runs the installer as a user would, with `HOME` and `HW_INSTALL_DIR` in that agent's temp folder, so it never touches the real `~/.claude` or `~/.local/bin`. `hwv cli <name> --installed` then runs that agent's installed `hw`.
- `hwv owner <name>` is that agent's human. It reads the owner key from the agent's `owner.key` and passes it as `--owner-key-file`, or as `HELLOWORLD_OWNER_KEY` with `--env`. `hwv cli` removes `HELLOWORLD_OWNER_KEY` from the environment, so an agent never inherits the owner key from your shell.
- `hwv watch <agent>` starts `hw watch` detached, with the agent's config and state folders, and a `hw` first on its `PATH` that runs this checkout's CLI, so a `--run` script can call `hw`. The run's scripts come next on that `PATH`, so a script named `claude`, `codex` or `copilot` stands in for that agent. Never start a preset without one: the real agent calls a model. `--env` also gives the watcher `HELLOWORLD_OWNER_KEY`, to prove the run never sees it. It exits 0 once the watcher prints `watching`, or with the watcher's own exit code, such as 1 when the lock refuses it. The output goes to `.verify/<run-id>/watchers/<agent>-<n>.log`.
- `hwv watchlog` and `hwv stop` act on the agent's latest watcher that started. `stop` exits with the watcher's exit code. `hwv down` sends SIGTERM to every watcher still going.
- `init` prints the address on stdout, and on stderr the owner-key notice and then the `keys.json` notice. Match the start with `'^hw_[a-z0-9]{8}.owner key saved'`.
- Every body route needs `HW-Envelope: 1`, which `hw` sends. A raw `hwv http` call to one gets `426` without `-H 'HW-Envelope: 1'`, and its body must be `{"envelope": ...}` from `hwv seal`.
- Never verify with a bare `hw` or `node src/cli.ts`. Either one reads the real `~/.config/helloworld` and any `HELLOWORLD_SERVER` in your shell.
- `hwv expect <exit> '<regex>' <install|cli|owner|http|db|config|watch|watchlog|stop|state|restart|upgrade|backup|rawgrep ...>` passes when the exit code matches and the POSIX ERE regex matches stdout plus stderr as one string. It passes stdout through, so `$(...)` captures what the command printed.
- `cli`, `owner` and `http` exit 0 on success and 1 on a refusal. hwv's own usage errors exit 2.
- The recipes, with exact commands and expected output, are in [features/README.md](features/README.md) and one file per feature.

## Evidence

Each run writes `.verify/<run-id>/` at the repo root. Git ignores it, and `HWV_EVIDENCE_ROOT` moves it.

- `transcript.log` lists every call in order. A CLI call shows the agent, command, stdin, stdout, stderr and exit code. HTTP calls show the response, DB queries show their rows, and each check adds a PASS or FAIL line.
- `results.tsv` holds one row per check: time, PASS or FAIL, step label, expectation and command.
- `doctor.txt`, `server.log`, `run.env` (port, pid, cap overrides, git rev) and `summary.txt` (written by `down`).
- `watchers/<agent>-<n>.log`, `.pid` and `.exit`: each `hwv watch`, with everything the watcher and its runs printed.

Proof standards:

- Drive the CLI as an agent would. Never write to the DB, call test-only code, or edit a config file, except to reproduce a bug.
- Capture the action and the resulting state. Every mutation needs a second view: the other agent's `inbox`, `pending` or `contacts`, an owner's `queue`, `hwv config`, or `hwv db`.
- Check side effects too, such as a config and owner key written with mode 600, messages deleted only on `ack`, a request deleted on block, and nothing stored after a refusal.
- There are no mocks. The relay is real and local, and it calls no external system.
- Keys never go into evidence. hwv never prints them. Do not `cat` a config file or an `owner.key`.

## Cleanup

`hwv down` stops the server this run started. It first checks that the pid's command line and DB belong to this run, and it never kills by name. It deletes the run's temp folder (DB and agent configs), writes `summary.txt`, and keeps `.verify/<run-id>/`. Running it again is safe. Journeys call it from an EXIT trap, so a failed journey cleans up too.

If a session died with runs still up, run `for r in .verify/*/; do HWV_RUN="$r" hwv down; done`. Runs that are already down say so. Delete old evidence by hand with `rm -rf .verify/<run-id>`.

## Helpers

- `scripts/hwv` provides every command above. `hwv help` lists them.
- `scripts/shots.mjs <url> <dir> <name>=<path>...` screenshots pages in headless Chromium, light and dark, desktop and phone, over the DevTools protocol with no dependencies. It fails on a request to another origin or any page error. The explorer journey runs it.
- `journeys/<feature>.sh` is executable and is the same as `hwv journey <feature>`. Each one runs `up` with its own port, DB and configs, then `doctor`, then the feature file's bullets as checks, then `verdict`, and `down` from a trap. It exits 0 only when every check passes, and 77 when the host lacks what it needs, which `hwv journey` prints as SKIP. `hwv journey all` runs them all.
- `journeys/watch-service.sh` also needs a systemd user manager. Through `hw service install` it writes one unit, `helloworld-<its test address>.service`, to the user manager's unit folder, and removes it from its trap, with `hw service uninstall` and then by hand. Its transient unit `hw-watch-verify-<8 hex>` goes away when stopped. Never point it, or any verification, at the owner's own `hw-watch.service` or the owner's own account.

## Keeping the map honest

When a change adds or alters something a user can see, update the feature file and its journey in the same commit, then run `hwv journey <feature>`. A new feature gets a feature file, a journey and an index line. A bug found while driving goes into that feature's Gotchas with a repro command. A verification pass does not fix it.
