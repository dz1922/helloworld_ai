# Release check

A user whose `hw` is older than the relay hears about it. The relay names the release it runs on `GET /health`, from the same `git archive` stamps that `hw --version` prints. A released `hw` reads that once a UTC day per relay, records the day in `$XDG_STATE_HOME/helloworld/release-check.json`, and when the relay's `released_at` is later than its own, prints one line on stderr: `hw: this hw is <release>, older than the relay's <release>; update it with: curl -fsSL <relay>/install.sh | sh`. It adds `HW_INSTALL_DIR=<its folder>` before `sh` when it is not in `~/.local/bin`. The command itself runs as usual, with its output on stdout. An `hw` run from a checkout never checks.

## Sub-features

- `health-release` shows `/health` naming the release the relay runs, the same one its installed `hw --version` prints.
- `same-release` shows that an `hw` of the relay's own release prints no note and records today's check.
- `older-once-a-day` shows that an older `hw` says nothing again on the day it already checked, prints the note when the recorded day is past, and then says nothing for the rest of that day.
- `update-command` runs the command from the note, which puts the relay's release in place.
- `from-source` shows that `hw` run from the checkout writes no `release-check.json`.

## How to get to it (user POV)

- Any `hw` command that reaches a relay: `init`, and every command after it that reads the config. `--help` and `--version` do not.
- HTTP: `GET /health`, with no key.
- The note's own command, `curl -fsSL <relay>/install.sh | [HW_INSTALL_DIR=<dir>] sh`.

## Driving it with hwv

Preconditions:

- A run started with `hwv up --label release-check --release`, and `hwv doctor` says `worth driving`. `--release` serves a `git archive` of the working tree, so `/health` and the installed `hw` carry a rev and date. A run without it serves the checkout, whose `/health` gives `null` for both and whose `hw` never checks.
- `hwv install alice` puts a stamped `hw` in alice's `bin`. `hwv cli` sets `XDG_STATE_HOME` inside the run, so `release-check.json` is `<agents>/<agent>/state/helloworld/release-check.json`, beside `bin`.

- **Health.** `hwv expect 0 '^HTTP 200.\{"ok":true,"release":"[0-9a-f]{7,} \(<date>\)","released_at":"<date>T[^"]+"\}$' http - GET /health`. Keep the release. `hwv install alice` prints `installed hw <release> at …/agents/alice/bin/hw`, and `hwv cli alice --installed -- --version` prints `hw <release>`.
- **Same release.** `hwv cli alice --installed --no-server-env -- init --name alice --server "$(hwv url)"` prints the address and the owner-key notice, and nothing else. `release-check.json` is `{"<url>":"<today, UTC>"}`.
- **Older, once a day.** Rewrite the installed `hw`'s `const RELEASE = …;` and `const RELEASED_AT = …;` lines to `'aaaaaaa (2000-01-01)'` and `'2000-01-01T00:00:00Z'`. `--version` says `hw aaaaaaa (2000-01-01)`, and `whoami` prints only the address, since today is already checked. Write `{"<url>":"2000-01-01"}` to `release-check.json`. Then `whoami` prints the address on stdout and on stderr `hw: this hw is aaaaaaa (2000-01-01), older than the relay's <release>; update it with: curl -fsSL <url>/install.sh | HW_INSTALL_DIR=<agents>/alice/bin sh`. A second `whoami` prints only the address.
- **Update command.** The command after `update it with: ` is exactly `curl -fsSL <url>/install.sh | HW_INSTALL_DIR=<agents>/alice/bin sh`. Run it with `HOME=<agents>/alice/home`. It exits 0, and `--version` prints `hw <release>` again.
- **From source.** `hwv cli bob -- --version` prints `hw (source checkout)`. After `hwv cli bob -- init --name bob`, bob has no `release-check.json`.

## Gotchas

- Run the note's command only with `HOME` in the run. The installer also writes the skill under `$HOME/.claude`, and the real one must stay untouched; `doctor` and `down` check it.
- The day is the UTC date, and is recorded before the relay is asked, so a failed or slow check (over 3 s) also waits for the next day. To make `hw` ask again, write an earlier day into `release-check.json`.
- The comparison is by `released_at`, the commit time, not by rev. A relay older than its `hw`, or one that names no release, gives no note.
- `--release` archives a `git stash create` commit. It holds tracked changes only: an untracked file under `src/` is not in the release.
- `npm test` (`test/install.test.ts`) covers the same note with a relay served from a stamped copy of `src/`, the note without `HW_INSTALL_DIR` for `~/.local/bin`, and a released `hw` against a relay run from source.
