#!/usr/bin/env bash
# Deploy a revision of this checkout to this host's helloworld relay, and roll back if it does not come up healthy.
#
#   sudo deploy/deploy.sh [rev]        rev defaults to HEAD
#
# Exports `git archive <rev>` to $DEPLOY_ROOT/releases/<shortrev> (once), installs deploy/helloworld-relay.service
# from that release if it differs, points $DEPLOY_ROOT/current at the release, restarts helloworld-relay and waits
# for $HEALTH_URL. On failure it points current back at the previous release, restores the previous unit and
# restarts. Running it again for the same rev converges to the same state.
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
unit=$service.service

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

[ -f "$release/deploy/$unit" ] || die "$short has no deploy/$unit to install"
previous=$(readlink "$root/current" || true)
backup=$root/.$unit.previous
unit_changed=0
if cmp -s "$release/deploy/$unit" "$unit_dir/$unit"; then
  say "$unit unchanged"
else
  [ -f "$unit_dir/$unit" ] && cp -p "$unit_dir/$unit" "$backup" || rm -f "$backup"
  install -m 0644 "$release/deploy/$unit" "$unit_dir/$unit"
  unit_changed=1
  say "installed $unit_dir/$unit"
  $systemctl daemon-reload
fi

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
  exit 0
fi

say "$health did not answer within ${timeout}s; rolling back"
if [ $unit_changed = 1 ]; then
  if [ -f "$backup" ]; then install -m 0644 "$backup" "$unit_dir/$unit"; else rm -f "$unit_dir/$unit"; fi
  $systemctl daemon-reload
  say "restored the previous $unit"
fi
if [ -n "$previous" ] && [ "$previous" != "$release" ]; then
  point "$previous"
  if $systemctl restart "$service" && healthy; then say "rolled back to $previous"; else say "$previous does not answer either"; fi
else
  say "no previous release to go back to"
fi
exit 1
