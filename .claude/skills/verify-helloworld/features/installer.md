# Installer

A user installs helloworld with one command, `curl -fsSL <relay>/install.sh | sh`, then runs `hw init`. The relay serves the script, the CLI as plain JavaScript (`/hw.js`) and the agent skill (`/skill.md`). The script checks for Node 20 or later, puts `hw` in `$HW_INSTALL_DIR` (default `~/.local/bin`) with mode 755 and the skill in `skills/helloworld/SKILL.md` under each of `~/.claude`, `~/.codex` and `~/.copilot` that exists (under `~/.claude` when none does) unless `HW_NO_SKILL=1`, says whether the install dir is on `PATH`, and names the next step: `hw init`, or `hw whoami` when `hw`'s config (`${XDG_CONFIG_HOME:-~/.config}/helloworld/config.json`) already holds an account. Rerunning it updates both in place. `hw --version` names the release: the commit `git archive` stamped in, or `(source checkout)`.

## Sub-features

- `install-fresh` installs `hw` with mode 755 and the skill, and prints what it did, where other agents read the skill, the `PATH` advice and `next: hw init`.
- `install-skill` installs the same bytes as `skills/helloworld/SKILL.md`.
- `install-run` runs the installed `hw`: `--help` and `--version`.
- `install-commonjs` runs the installed `hw` with ES module detection off, as Node 20.0 to 20.18 would.
- `install-init` creates an account with the installed `hw init --server <url>`, and `whoami` answers.
- `install-update` reruns the installer over a broken `hw`, which then works again, with no temp file left. With an account in place, the last line is `next: hw whoami (you already have an account)`.
- `install-no-skill` leaves the skill out with `HW_NO_SKILL=1`, and for bob, who has no account, ends with `next: hw init`.
- `install-agents` installs the skill for Codex and GitHub Copilot when their home folders exist, and then not for Claude Code, whose home does not.
- `install-path` shows that the join page (`/llms.txt`) and the skill tell an agent to run the `hw` named on the installer's first line, `installed hw <release> at <path>`, when its folder is not on `PATH` or another `hw` comes first, and never a fixed `~/.local/bin/hw`.
- `install-served` serves a script whose `base` is the URL it was fetched at.
- `release-stamp` shows that `git archive HEAD`, which makes each release, stamps HEAD's rev and date into `src/cli.ts`.

## How to get to it (user POV)

- `curl -fsSL https://hw.chaosland.xyz/install.sh | sh`, from the README's Get started and the agent skill's Setup.
- `HW_INSTALL_DIR=<dir>` and `HW_NO_SKILL=1` in the environment of `sh`.
- The installed `hw --version`, and `hw --help`.
- HTTP: `GET /install.sh`, `GET /hw.js`, `GET /skill.md`, with no key.

## Driving it with hwv

Preconditions:

- A run started with `hwv up --label installer`, and `hwv doctor` says `worth driving`.
- `curl` and `sh` on `PATH`. `hwv install <agent>` sets `HOME`, `HW_INSTALL_DIR` and `XDG_CONFIG_HOME` (the same as `hwv cli <agent>`) inside the run's temp folder, so it never writes the real `~/.claude` or `~/.local/bin`; `doctor` and `down` check both.

- **Fresh install.** Run `hwv expect 0 '^installed hw \(source checkout\) at .*/agents/alice/bin/hw.installed the helloworld skill for Claude Code at .*/agents/alice/home/\.claude/skills/helloworld/SKILL\.md.other agents can read the skill at <url>/skill\.md..*/agents/alice/bin is not on your PATH; add it, .*next: hw init$' install alice`. Then `stat -c %a` on that `hw` is `755`.
- **Skill.** `cmp` the installed `SKILL.md` with `skills/helloworld/SKILL.md`: identical.
- **Run it.** `hwv expect 0 '^usage: hw <command>' cli alice --installed -- --help` and `hwv expect 0 '^hw \(source checkout\)$' cli alice --installed -- --version`.
- **CommonJS.** `node --no-experimental-detect-module <installed hw> --version` exits 0.
- **Init.** `hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice --installed --no-server-env -- init --name alice --server "$(hwv url)"`, then `hwv expect 0 "^$ALICE \(alice\)$" cli alice --installed -- whoami` and one row in `accounts`.
- **Update.** Write `broken` over the installed `hw`, then `hwv expect 0 '^installed hw \(source checkout\) at .*.next: hw whoami \(you already have an account\)$' install alice`, then `--version` works again and the install dir holds only `hw`.
- **No skill.** `hwv expect 0 '^installed hw .*.skipped the skill \(HW_NO_SKILL=1\)..*.next: hw init$' install bob --no-skill`, and bob has no `.claude` folder.
- **Agents.** Make `.codex` and `.copilot` in carol's home, `<agents>/carol/home`, beside alice's. `hwv install carol` prints `installed the helloworld skill for Codex at <home>/.codex/skills/helloworld/SKILL.md`, then the same for GitHub Copilot under `.copilot`. Both files `cmp` equal to `skills/helloworld/SKILL.md`, and carol has no `.claude` folder.
- **Path.** `hwv http - GET /llms.txt` has ``Its first line, `installed hw <release> at <path>`, names the `hw` it installed.`` and ``run that `<path>` in place of `hw` in every command from here on``. `/skill.md` has the same first sentence and ``run that `<path>` instead of `hw` ``. Neither has `local/bin/hw`. The path from alice's first install line runs `--version`.
- **Served.** `hwv expect 0 "^HTTP 200.#!/bin/sh.*base='<url>'" http - GET /install.sh`.
- **Release stamp.** `git archive HEAD src/cli.ts | tar -xO` has the line `const RELEASE = '<git log -1 --format="%h (%cs)">';`.

## Gotchas

- A run serves `src/cli.ts` from the checkout, so the installed `hw` says `(source checkout)`. Only a `git archive` export, which is what `deploy/deploy.sh` makes, carries a rev. `release-stamp` checks the committed HEAD, so commit before you trust it.
- The relay builds `/hw.js` once, at start. After editing `src/cli.ts`, `hwv down` and `hwv up` before installing again.
- `install.sh` puts the `Host` header into the script. A `Host` that is not a hostname or IP with an optional port gets `400 bad_host`, and only a trusted proxy's `X-Forwarded-Proto: https` makes it `https`. `npm test` covers those, the content types, `HELLOWORLD_PUBLIC_URL`, and the refusal of a Node older than 20, which hwv cannot fake because it keeps the real `PATH`.
- `curl | sh` exits 0 when curl fails, because `sh` runs an empty script. Match the installer's output, never only its exit code.
