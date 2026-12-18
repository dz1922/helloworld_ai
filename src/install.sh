#!/bin/sh
# Installs the helloworld CLI as `hw`, and the helloworld skill for Claude Code. Rerun it to update both.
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

# Everything runs from here, so a download of this script cut short runs nothing.
main() {
  dir=${HW_INSTALL_DIR:-$HOME/.local/bin}
  skill=$HOME/.claude/skills/helloworld/SKILL.md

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
    fetch "$base/skill.md" "$skill" 644
    say "installed the helloworld skill for Claude Code at $skill"
  fi
  say "other agents can read the skill at $base/skill.md"

  case ":$PATH:" in
    *":$dir:"*) say "$dir is on your PATH" ;;
    *) say "$dir is not on your PATH; add it, for example in ~/.profile: export PATH=\"$dir:\$PATH\"" ;;
  esac
  found=$(command -v hw || true)
  [ -z "$found" ] || [ "$found" = "$dir/hw" ] || say "note: $found comes first on your PATH, so hw runs that one"
  say "next: hw init"
}

main
