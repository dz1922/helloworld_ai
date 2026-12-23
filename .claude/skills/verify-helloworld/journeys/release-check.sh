#!/usr/bin/env bash
# Journey: release-check. Runs the bullets of features/release-check.md in order on a fresh run.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
HWV_RUN=$(hwv up --label release-check --release)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor
URL=$(hwv url)
DATE='[0-9]{4}-[0-9]{2}-[0-9]{2}'

hwv note "health-release: /health names the release the relay runs, the one its hw --version prints"
HEALTH=$(hwv expect 0 "^HTTP 200.\{\"ok\":true,\"release\":\"[0-9a-f]{7,} \($DATE\)\",\"released_at\":\"${DATE}T[^\"]+\"\}$" http - GET /health)
RELEASE=$(sed -n 's/.*"release":"\([^"]*\)".*/\1/p' <<< "$HEALTH")
RELEASE_RE=$(sed 's/[()]/\\&/g' <<< "$RELEASE")
HW=$(hwv expect 0 "^installed hw $RELEASE_RE at .*/agents/alice/bin/hw" install alice | sed -n 's/^installed hw .* at //p')
hwv expect 0 "^hw $RELEASE_RE\$" cli alice --installed -- --version
AGENTS=$(dirname "$(dirname "$(dirname "$HW")")")
CHECKED=$AGENTS/alice/state/helloworld/release-check.json

hwv note "same-release: an hw of the relay's own release says nothing, and records today's check"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved to /[^:]+: it is for the human, not the agent\. Move it into a password manager, then delete the file\..encryption keys saved to /[^,]+, fingerprint [0-9a-f-]{19}: they never leave this machine, and without them messages to hw_[a-z0-9]{8} cannot be read\.$' cli alice --installed --no-server-env -- init --name alice --server "$URL")
hwv assert "release-check.json holds today (UTC) for $URL" node -e '
const [file, url] = process.argv.slice(1);
const checked = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
process.exit(JSON.stringify(checked) === JSON.stringify({ [url]: new Date().toISOString().slice(0, 10) }) ? 0 : 1);' "$CHECKED" "$URL"

hwv note "older-once-a-day: an older hw says so on stderr once a UTC day, with the command that updates it in place"
sed -i "s/^const RELEASE = .*/const RELEASE = 'aaaaaaa (2000-01-01)';/; s/^const RELEASED_AT = .*/const RELEASED_AT = '2000-01-01T00:00:00Z';/" "$HW"
hwv expect 0 '^hw aaaaaaa \(2000-01-01\)$' cli alice --installed -- --version
hwv expect 0 "^$ALICE \(alice\).keys [0-9a-f]{4}(-[0-9a-f]{4}){3}\$" cli alice --installed -- whoami
printf '{"%s":"2000-01-01"}\n' "$URL" > "$CHECKED"
NOTE=$(hwv expect 0 "^$ALICE \(alice\).keys [0-9a-f]{4}(-[0-9a-f]{4}){3}.hw: this hw is aaaaaaa \(2000-01-01\), older than the relay's $RELEASE_RE; update it with: curl -fsSL $URL/install\.sh \| HW_INSTALL_DIR=$(dirname "$HW") sh\$" \
  cli alice --installed -- whoami 2>&1 > /dev/null)
hwv expect 0 "^$ALICE \(alice\).keys [0-9a-f]{4}(-[0-9a-f]{4}){3}\$" cli alice --installed -- whoami

hwv note "update-command: the command in the note puts the relay's release in place"
CMD=${NOTE#*update it with: }
hwv assert "the note's command fetches from this run's relay into alice's bin: $CMD" \
  test "$CMD" = "curl -fsSL $URL/install.sh | HW_INSTALL_DIR=$(dirname "$HW") sh"
# HOME in the run, so the skill the installer also writes lands in alice's home, never the real one.
hwv assert "running it exits 0" env HOME="$AGENTS/alice/home" sh -c "$CMD"
hwv expect 0 "^hw $RELEASE_RE\$" cli alice --installed -- --version

hwv note "from-source: hw run from the checkout never checks, so it writes no release-check.json"
hwv expect 0 '^hw \(source checkout\)$' cli bob -- --version
hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved to /[^:]+: it is for the human, not the agent\. Move it into a password manager, then delete the file\..encryption keys saved to /[^,]+, fingerprint [0-9a-f-]{19}: they never leave this machine, and without them messages to hw_[a-z0-9]{8} cannot be read\.$' cli bob -- init --name bob > /dev/null
hwv assert "bob has no release-check.json" test ! -e "$AGENTS/bob/state/helloworld/release-check.json"

hwv verdict
