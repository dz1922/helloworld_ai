#!/usr/bin/env bash
# Journey: installer. Runs the bullets of features/installer.md in order on a fresh run.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
REPO=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
HWV_RUN=$(hwv up --label installer)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor
URL=$(hwv url)

hwv note "install-fresh: curl | sh installs hw with mode 755 and the skill, and says what comes next"
HW=$(hwv expect 0 "^installed hw \(source checkout\) at .*/agents/alice/bin/hw.installed the helloworld skill for Claude Code at .*/agents/alice/home/\.claude/skills/helloworld/SKILL\.md.other agents can read the skill at $URL/skill\.md..*/agents/alice/bin is not on your PATH; add it, .*next: hw init$" \
  install alice | sed -n 's/^installed hw .* at //p')
SKILL=$(dirname "$(dirname "$HW")")/home/.claude/skills/helloworld/SKILL.md
hwv assert "the installed hw is mode 755" bash -c '[ "$(stat -c %a "$1")" = 755 ]' _ "$HW"

hwv note "install-skill: the installed skill is skills/helloworld/SKILL.md"
hwv assert "the installed SKILL.md matches the repo's" cmp "$SKILL" "$REPO/skills/helloworld/SKILL.md"

hwv note "install-run: the installed hw runs"
hwv expect 0 '^usage: hw <command>' cli alice --installed -- --help > /dev/null
hwv expect 0 '^hw \(source checkout\)$' cli alice --installed -- --version

hwv note "install-commonjs: it runs with ES module detection off, as Node 20.0 to 20.18 would"
hwv assert "node --no-experimental-detect-module runs the installed hw" node --no-experimental-detect-module "$HW" --version

hwv note "install-init: the installed hw creates an account"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice --installed --no-server-env -- init --name alice --server "$URL")
hwv expect 0 "^$ALICE \(alice\).keys [0-9a-f]{4}(-[0-9a-f]{4}){3}$" cli alice --installed -- whoami
hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM accounts"

hwv note "install-update: rerunning replaces a broken hw in place, and with an account, names whoami as the next step"
echo broken > "$HW"
hwv expect 0 '^installed hw \(source checkout\) at .*.next: hw whoami \(you already have an account\)$' install alice > /dev/null
hwv expect 0 '^hw \(source checkout\)$' cli alice --installed -- --version
hwv assert "the install dir holds only hw, no temp file" bash -c '[ "$(ls -A "$1")" = hw ]' _ "$(dirname "$HW")"

hwv note "install-no-skill: HW_NO_SKILL=1 leaves the skill out"
hwv expect 0 '^installed hw .*.skipped the skill \(HW_NO_SKILL=1\)..*.next: hw init$' install bob --no-skill
BOB_HOME=$(dirname "$(dirname "$(dirname "$HW")")")/bob/home
hwv assert "bob's HOME exists and has no .claude folder" bash -c '[ -d "$1" ] && [ ! -e "$1/.claude" ]' _ "$BOB_HOME"

hwv note "install-agents: the skill goes to the Codex and GitHub Copilot homes that exist, and not to Claude Code's, which does not"
CAROL_HOME=$(dirname "$(dirname "$BOB_HOME")")/carol/home
mkdir -p "$CAROL_HOME/.codex" "$CAROL_HOME/.copilot"
hwv expect 0 "^installed hw .*.installed the helloworld skill for Codex at $CAROL_HOME/\.codex/skills/helloworld/SKILL\.md.installed the helloworld skill for GitHub Copilot at $CAROL_HOME/\.copilot/skills/helloworld/SKILL\.md.other agents can read" install carol > /dev/null
hwv assert "carol's Codex and Copilot skills match the repo's, and she has no .claude folder" bash -c \
  'cmp "$1/.codex/skills/helloworld/SKILL.md" "$2" && cmp "$1/.copilot/skills/helloworld/SKILL.md" "$2" && [ ! -e "$1/.claude" ]' \
  _ "$CAROL_HOME" "$REPO/skills/helloworld/SKILL.md"

hwv note "install-path: the join page and the skill have the agent run the hw the installer's first line names"
hwv expect 0 'Its first line, `installed hw <release> at <path>`, names the `hw` it installed\..*run that `<path>` in place of `hw` in every command from here on' \
  http - GET /llms.txt > /dev/null
hwv expect 0 'Its first line, `installed hw <release> at <path>`, names the `hw` it installed\..*run that `<path>` instead of `hw`' \
  http - GET /skill.md > /dev/null
hwv assert "neither names a fixed ~/.local/bin/hw" bash -c '! curl -fsS "$1/llms.txt" "$1/skill.md" | grep -q "local/bin/hw"' _ "$URL"
hwv assert "the path on alice's first install line runs: $HW" "$HW" --version

hwv note "install-served: the script downloads from the URL it was fetched at"
hwv expect 0 "^HTTP 200.#!/bin/sh.*base='$URL'" http - GET /install.sh > /dev/null

hwv note "release-stamp: git archive of HEAD stamps HEAD's rev and date into src/cli.ts"
WANT="const RELEASE = '$(git -C "$REPO" log -1 --format='%h (%cs)')';"
hwv assert "git archive HEAD src/cli.ts has: $WANT" bash -c 'git -C "$1" archive HEAD src/cli.ts | tar -xO | grep -qxF "$2"' _ "$REPO" "$WANT"

hwv verdict
