#!/usr/bin/env bash
# Deploy a revision of this checkout to this host's helloworld relay, and roll back if it does not come up healthy.
#
#   sudo deploy/deploy.sh [rev]        rev defaults to HEAD
#
# Exports `git archive <rev>` to $DEPLOY_ROOT/releases/<shortrev> (once), installs each of its units (the relay, and
# the backup service and its timer) that differs, points $DEPLOY_ROOT/current at the release, restarts
# helloworld-relay and waits for $HEALTH_URL. Once the relay answers it enables and starts the backup timer. On
# failure it points current back at the previous release, restores the previous units and restarts. Running it again
# for the same rev converges to the same state.
#
# Dry run, touching no system path: DEPLOY_ROOT=<tmpdir> SYSTEMCTL=echo deploy/deploy.sh [rev]
set -euo pipefail

rev=${1:-HEAD}
root=${DEPLOY_ROOT:-/opt/helloworld}
unit_dir=${UNIT_DIR:-${DEPLOY_ROOT:+$DEPLOY_ROOT/systemd}}
unit_dir=${unit_dir:-/etc/systemd/system}
systemctl=${SYSTEMCTL:-systemctl}
health=${HEALTH_URL:-http://127.0.0.1:8787/health}
timeout=${HEALTH_TIMEOUT:-30}
service=helloworld-relay
timer=helloworld-backup.timer
units=("$service.service" helloworld-backup.service "$timer")

say() { echo "deploy: $*"; }
die() { echo "deploy: $*" >&2; exit 1; }
[ -n "${DEPLOY_ROOT:-}" ] || [ "$(id -u)" = 0 ] || die "run it with sudo, or set DEPLOY_ROOT for a dry run"

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
git() { command git -c safe.directory="$repo" -C "$repo" "$@"; } # root runs git in a checkout it does not own
short=$(git rev-parse --short "$rev^{commit}") || die "unknown revision $rev"
release=$root/releases/$short

mkdir -p "$root/releases" "$unit_dir"
if [ -d "$release" ]; then
  say "release $short already exported at $release"
else
  tmp=$(mktemp -d "$root/releases/.$short.XXXXXX")
  git archive "$short" | tar -x -C "$tmp"
  chmod 755 "$tmp"
  mv -T "$tmp" "$release" # a half-written export never sits under the release's name
  say "exported $short to $release"
fi

[ -f "$release/deploy/$service.service" ] || die "$short has no deploy/$service.service to install"
previous=$(readlink "$root/current" || true)
changed=()
for unit in "${units[@]}"; do
  if [ ! -f "$release/deploy/$unit" ]; then
    say "$short has no deploy/$unit; leaving the installed one as it is"
  elif cmp -s "$release/deploy/$unit" "$unit_dir/$unit"; then
    say "$unit unchanged"
  else
    if [ -f "$unit_dir/$unit" ]; then cp -p "$unit_dir/$unit" "$root/.$unit.previous"; else rm -f "$root/.$unit.previous"; fi
    install -m 0644 "$release/deploy/$unit" "$unit_dir/$unit"
    changed+=("$unit")
    say "installed $unit_dir/$unit"
  fi
done
[ ${#changed[@]} = 0 ] || $systemctl daemon-reload

point() { # <release dir>: swap the current symlink in one rename
  ln -sfn "$1" "$root/.current.new"
  mv -T "$root/.current.new" "$root/current"
  say "current -> $1"
}

healthy() {
  local _
  for _ in $(seq "$timeout"); do
    curl -sf -o /dev/null "$health" && return 0
    sleep 1
  done
  return 1
}

point "$release"
if $systemctl restart "$service" && healthy; then
  say "$short is live: $health answers"
  if [ -f "$unit_dir/$timer" ]; then
    $systemctl enable --now "$timer"
    if [[ " ${changed[*]} " == *" $timer "* ]]; then $systemctl restart "$timer"; fi
    say "$timer is enabled and started"
  fi
  exit 0
fi

say "$health did not answer within ${timeout}s; rolling back"
for unit in "${changed[@]}"; do
  if [ -f "$root/.$unit.previous" ]; then
    install -m 0644 "$root/.$unit.previous" "$unit_dir/$unit"
    say "restored the previous $unit"
  else
    rm -f "$unit_dir/$unit"
    say "removed $unit, which was not installed before"
  fi
done
[ ${#changed[@]} = 0 ] || $systemctl daemon-reload
if [ -n "$previous" ] && [ "$previous" != "$release" ]; then
  point "$previous"
  if $systemctl restart "$service" && healthy; then say "rolled back to $previous"; else say "$previous does not answer either"; fi
else
  say "no previous release to go back to"
fi
exit 1
