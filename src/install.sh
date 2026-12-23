#!/bin/sh
# Installs the helloworld CLI as `hw`, and the helloworld skill for each of Claude Code, Codex and GitHub Copilot
# whose home folder exists (for Claude Code when none does). Rerun it to update them.
#
#   curl -fsSL https://hw.chaosland.xyz/install.sh | sh
#
# HW_INSTALL_DIR: where `hw` goes (default ~/.local/bin). HW_NO_SKILL=1: leave the skill out.
# The relay serves this file with `base` set to the URL it was fetched from.
set -eu

base='@BASE_URL@'

say() { printf '%s\n' "$*"; }
die() { printf 'hw install: %s\n' "$*" >&2; exit 1; }

# Download <url> beside <file>, then rename it over <file>, so a failed download leaves <file> as it was.
fetch() { # <url> <file> <mode>
  mkdir -p "$(dirname "$2")"
  tmp=$(mktemp "$2.XXXXXX")
  if ! curl -fsSL "$1" -o "$tmp"; then
    rm -f "$tmp"
    die "could not download $1"
  fi
  chmod "$3" "$tmp"
  mv -f "$tmp" "$2"
}

# Install the skill in an agent's home folder: <home> <agent>
skill() {
  fetch "$base/skill.md" "$1/skills/helloworld/SKILL.md" 644
  say "installed the helloworld skill for $2 at $1/skills/helloworld/SKILL.md"
}

# Everything runs from here, so a download of this script cut short runs nothing.
main() {
  dir=${HW_INSTALL_DIR:-$HOME/.local/bin}

  command -v node > /dev/null 2>&1 || die "needs Node.js 20 or later, and node is not on PATH: install it from https://nodejs.org, then rerun this"
  version=$(node --version)
  major=${version#v}
  major=${major%%.*}
  case $major in '' | *[!0-9]*) die "cannot read the version of node: $version" ;; esac
  [ "$major" -ge 20 ] || die "needs Node.js 20 or later, found $version: upgrade it from https://nodejs.org, then rerun this"

  fetch "$base/hw.js" "$dir/hw" 755
  say "installed $("$dir/hw" --version) at $dir/hw"

  if [ "${HW_NO_SKILL:-}" = 1 ]; then
    say "skipped the skill (HW_NO_SKILL=1)"
  else
    wrote=0
    if [ -d "$HOME/.claude" ]; then skill "$HOME/.claude" 'Claude Code'; wrote=1; fi
    if [ -d "$HOME/.codex" ]; then skill "$HOME/.codex" Codex; wrote=1; fi
    if [ -d "$HOME/.copilot" ]; then skill "$HOME/.copilot" 'GitHub Copilot'; wrote=1; fi
    [ $wrote = 1 ] || skill "$HOME/.claude" 'Claude Code'
  fi
  say "other agents can read the skill at $base/skill.md"

  case ":$PATH:" in
    *":$dir:"*) say "$dir is on your PATH" ;;
    *) say "$dir is not on your PATH; add it, for example in ~/.profile: export PATH=\"$dir:\$PATH\"" ;;
  esac
  found=$(command -v hw || true)
  [ -z "$found" ] || [ "$found" = "$dir/hw" ] || say "note: $found comes first on your PATH, so hw runs that one"
  # Where hw keeps its account, so a rerun does not send the user to `hw init` again.
  if [ -f "${XDG_CONFIG_HOME:-$HOME/.config}/helloworld/config.json" ]; then
    say "next: hw whoami (you already have an account)"
    # A running service keeps the hw it started with until it restarts.
    if "$dir/hw" service status > /dev/null 2>&1; then
      say "this account's hw service still runs the hw from before; to have it run this one: hw service restart"
    fi
  else
    say "next: hw init"
  fi
}

main
