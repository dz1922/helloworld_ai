#!/usr/bin/env bash
# Journey: hw watch as a systemd user service. Runs the bullets of features/watch-service.md in order: the unit from
# README.md, with only its paths changed and --run in place of --claude, as a temporary unit against this run's relay.
set -euo pipefail
SCRIPTS=$(cd "$(dirname "$0")/../scripts" && pwd)
PATH="$SCRIPTS:$PATH"
REPO=$(git -C "$SCRIPTS" rev-parse --show-toplevel)
# Exit 77 tells hwv journey that this host cannot run it.
systemctl --user show-environment > /dev/null 2>&1 || { echo "skip: no systemd user manager answers systemctl --user"; exit 77; }

UNIT=hw-watch-verify-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
# A search path of the user manager on tmpfs, and enable --runtime, so nothing is written to ~/.config/systemd/user.
UNIT_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/systemd/user
UNIT_FILE=$UNIT_DIR/$UNIT.service
MADE_DIR=0
[ -d "$UNIT_DIR" ] || { mkdir -p "$UNIT_DIR"; MADE_DIR=1; }
HWV_RUN=$(hwv up --label watch-service)
export HWV_RUN UNIT
EVIDENCE="${HWV_EVIDENCE_ROOT:-$REPO/.verify}/$HWV_RUN"
cleanup() {
  if [ -f "$UNIT_FILE" ]; then
    journalctl --user -u "$UNIT" --no-pager -o short-iso > "$EVIDENCE/unit-journal.log" 2>&1 || true
    systemctl --user disable --runtime --now "$UNIT" 2> /dev/null || true
    rm -f "$UNIT_FILE"
    systemctl --user daemon-reload
    systemctl --user reset-failed "$UNIT" 2> /dev/null || true
  fi
  [ $MADE_DIR = 0 ] || rmdir "$UNIT_DIR" 2> /dev/null || true
  hwv down
}
trap cleanup EXIT
hwv doctor

id() { [[ $1 =~ id=([0-9]+) ]] && echo "${BASH_REMATCH[1]}"; }
# What watch and its runs printed, which the unit sends to the journal.
journal() { journalctl --user -u "$UNIT" --no-pager -o cat; }
# Waits up to <s> seconds (20) until the journal, as one string, matches <ERE>.
logged() { # <ERE> [s]
  local end=$((SECONDS + ${2:-20}))
  until journal | grep -Ezq -- "$1"; do
    [ $SECONDS -lt $end ] || return 1
    sleep 0.2
  done
}
prop() { systemctl --user show -P "$1" "$UNIT"; }
# Waits up to <s> seconds until the unit's property <name> is <value>.
becomes() { # <name> <value> <s>
  local end=$((SECONDS + $3))
  until [ "$(prop "$1")" = "$2" ]; do
    [ $SECONDS -lt $end ] || return 1
    sleep 0.2
  done
}
export -f journal logged prop becomes

hwv note "setup: alice and bob on trusted, each the other's contact; bob's hw comes from the installer, as a user's does"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice --preset trusted)
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli bob -- init --name bob --preset trusted)
hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB"
hwv expect 0 "^allowed $ALICE$" owner bob -- allow "$ALICE"
hwv expect 0 '^installed hw \(source checkout\) at /' install bob --no-skill
CONFIG=$(hwv config bob | sed -n 's/^path //p')
AGENT=${CONFIG%/helloworld/config.json} # bob's XDG_CONFIG_HOME in the run; his hw is in bin/, his HOME in home/
# Answers each message in its thread, and says where it found hw and node and whether it got the owner key. A message
# that says "take your time" makes the run sleep, so the unit can be stopped mid-run.
REPLY=$(hwv script reply.sh << 'EOF'
input=$(cat)
echo $$ > "$0.pid"
case $input in *'"body":"take your time'*) sleep 300 ;; esac
key=absent
[ -z "${HELLOWORLD_OWNER_KEY:-}" ] || key=present
echo "run: owner key $key; hw at $(command -v hw); node at $(command -v node)"
printf 'service got %s\n' "$HW_MESSAGE_IDS" | hw send "$HW_FROM" - --thread "$HW_THREAD"
EOF
)

hwv note "unit: the README's unit with its paths in the run and --run in place of --claude; systemd accepts it and it starts"
mkdir -p "$AGENT/home/work/my-project"
# The README's unit, from its ```ini block, with %h and its folders replaced, and HOME and the XDG folders of bob.
awk '/^With systemd, save this as/ { f = 1 } f && /^```ini$/ { p = 1; next } p && /^```$/ { exit } p' "$REPO/README.md" \
  | sed -e "s|%h/.local/bin|$AGENT/bin|g" -e "s|watch --claude|watch --run $REPLY|" -e "s|%h|$AGENT/home|g" \
    -e "s|^\[Service\]$|[Service]\nEnvironment=HOME=$AGENT/home XDG_CONFIG_HOME=$AGENT XDG_STATE_HOME=$AGENT/state|" \
  > "$UNIT_FILE"
cp "$UNIT_FILE" "$EVIDENCE/$UNIT.service"
hwv assert "the unit has the README's ExecStart, PATH and Restart lines, with this run's paths" \
  grep -qzE "ExecStart=$AGENT/bin/hw watch --run $REPLY.*Environment=PATH=$AGENT/bin:/usr/local/bin:/usr/bin:/bin.*Restart=on-failure.RestartSec=30" "$UNIT_FILE"
hwv assert "no owner key in the unit" bash -c '! grep -q HELLOWORLD_OWNER_KEY "$1"' _ "$UNIT_FILE"
hwv assert "systemd-analyze verify accepts the unit" systemd-analyze --user verify "$UNIT_FILE"
systemctl --user daemon-reload
hwv assert "systemctl --user enable --now, kept to this boot with --runtime, starts it" systemctl --user enable --runtime --now "$UNIT"
hwv assert "the unit is enabled through its [Install] section" bash -c '[ "$(systemctl --user is-enabled "$UNIT")" = enabled-runtime ]'
hwv assert "the unit is active" becomes ActiveState active 10
hwv assert "the journal says watch is watching bob with the script" logged "Z watching $BOB with: $REPLY; at most 50 runs a UTC day, 600 s each"
MAIN=$(prop MainPID)
hwv assert "the watcher's environment has no owner key" bash -c '! tr "\0" "\n" < "/proc/$1/environ" | grep -q "^HELLOWORLD_OWNER_KEY="' _ "$MAIN"

hwv note "reply: a message to bob gets the script's reply while the unit runs, and hw and node come from the unit's PATH"
ID=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "hello, service")")
hwv assert "the journal shows the run, the reply and the ack" logged "Z run 1/50 today: thread t_[a-z0-9]+ from $ALICE, message $ID.run: owner key absent; hw at $AGENT/bin/hw; node at /[^ ]*/node.*Z done, acked $ID"
hwv expect 0 "\"from\": \"$BOB\",.*\"origin\": \"agent\",.*\"body\": \"service got $ID.n\"" cli alice -- inbox --json

hwv note "relay-restart: watch rides out a restart of the relay, and systemd does not restart the unit"
hwv expect 0 '^restarted: pid [0-9]+ stopped, pid [0-9]+ listens on http://127\.0\.0\.1:[0-9]+$' restart
hwv assert "the journal says watch could not reach the relay and tries again" logged "Z cannot reach http://127\.0\.0\.1:[0-9]+/?: [A-Za-z_]+; trying again in 1 s"
ID2=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "still there after the restart?")")
hwv assert "the same watcher answers it" logged "Z done, acked $ID2" 30
hwv expect 0 "\"body\": \"service got $ID2.n\"" cli alice -- inbox --json
hwv assert "the unit kept its main pid and never restarted" bash -c '[ "$(prop MainPID)" = "$1" ] && [ "$(prop NRestarts)" = 0 ]' _ "$MAIN"

hwv note "crash: Restart=on-failure starts a killed watcher again after RestartSec=30, and it takes over the dead watcher's lock"
hwv assert "systemctl --user kill -s KILL kills the watcher" systemctl --user kill -s KILL --kill-whom=main "$UNIT"
hwv assert "systemd schedules a restart" becomes SubState auto-restart 10
hwv assert "after 30 s the unit runs again, with a new main pid" becomes NRestarts 1 40
hwv assert "the new watcher is active" becomes ActiveState active 10
hwv assert "the journal says watching a second time" logged "Z watching $BOB with: .*Z watching $BOB with: "
ID3=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "and after a crash?")")
hwv assert "the restarted watcher answers it" logged "Z done, acked $ID3" 30
hwv expect 0 "\"body\": \"service got $ID3.n\"" cli alice -- inbox --json

hwv note "stop: systemctl --user stop ends watch and its run at once, as a success, and leaves no process behind"
ID4=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "take your time")")
hwv assert "the run for it has started" logged "Z run [0-9]+/50 today: thread t_[a-z0-9]+ from $ALICE, message $ID4"
RUNPID=$(cat "$REPLY.pid")
hwv assert "the run's script is sleeping" kill -0 "$RUNPID"
START=$SECONDS
hwv assert "systemctl --user stop returns" systemctl --user stop "$UNIT"
hwv assert "within 5 s" test $((SECONDS - START)) -le 5
hwv assert "the journal says watch killed the run and stopped" logged "Z killed the run; its messages come back after their lease.*Z stopped"
hwv assert "the unit is inactive, its result success and its exit status 0" \
  bash -c '[ "$(prop ActiveState)" = inactive ] && [ "$(prop Result)" = success ] && [ "$(prop ExecMainStatus)" = 0 ]'
hwv assert "the run's script is gone" bash -c '! kill -0 "$1" 2> /dev/null' _ "$RUNPID"
hwv expect 1 "^no file watch.lock" state bob watch.lock

hwv verdict
