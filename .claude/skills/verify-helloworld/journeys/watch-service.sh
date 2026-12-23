#!/usr/bin/env bash
# Journey: hw watch as a systemd user service, made by `hw service install` from the installed hw. Runs the bullets of
# features/watch-service.md in order, with --run and a script in place of --claude, against this run's relay.
set -euo pipefail
SCRIPTS=$(cd "$(dirname "$0")/../scripts" && pwd)
PATH="$SCRIPTS:$PATH"
REPO=$(git -C "$SCRIPTS" rev-parse --show-toplevel)
# Exit 77 tells hwv journey that this host cannot run it.
systemctl --user show-environment > /dev/null 2>&1 || { echo "skip: no systemd user manager answers systemctl --user"; exit 77; }

# The user manager's own unit folder, where hw service install writes. The journey writes nothing else there: only the
# unit named after its test account, and the link that enabling it makes.
UNIT_DIR=$(systemctl --user show -P UnitPath | tr ' ' '\n' | grep '/systemd/user$' | grep -vE '^/(run|etc|usr)/' | head -1)
# A watcher in a transient unit, as one from a unit made by hand runs, which install must refuse to replace.
OTHER=hw-watch-verify-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
UNIT=''
HWV_RUN=$(hwv up --label watch-service)
export HWV_RUN
EVIDENCE="${HWV_EVIDENCE_ROOT:-$REPO/.verify}/$HWV_RUN"
cleanup() {
  systemctl --user stop "$OTHER" 2> /dev/null || true
  if [ -n "$UNIT" ]; then
    journalctl --user -u "$UNIT" --no-pager -o short-iso > "$EVIDENCE/unit-journal.log" 2>&1 || true
    hwv cli bob --installed -- service uninstall > /dev/null 2>&1 || true
    # In case hw could not remove it.
    systemctl --user disable --now "$UNIT" 2> /dev/null || true
    rm -f "${UNIT_DIR:?}/${UNIT:?}"
    systemctl --user daemon-reload
    systemctl --user reset-failed "$UNIT" 2> /dev/null || true
  fi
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
UNIT=helloworld-$BOB.service
UNIT_FILE=$UNIT_DIR/$UNIT
export UNIT UNIT_FILE
CONFIG=$(hwv config bob | sed -n 's/^path //p')
AGENT=${CONFIG%/helloworld/config.json} # bob's XDG_CONFIG_HOME in the run; his hw is in bin/, his HOME in home/
WORK=$AGENT/home/work/my-project
mkdir -p "$WORK"
# Answers each message in its thread, and says where it found hw and node, the folder it runs in, and whether it got
# the owner key. A message that says "take your time" makes the run sleep, so the unit can be stopped mid-run.
REPLY=$(hwv script reply.sh << 'EOF'
input=$(cat)
echo $$ > "$0.pid"
case $input in *'"body":"take your time'*) sleep 300 ;; esac
key=absent
[ -z "${HELLOWORLD_OWNER_KEY:-}" ] || key=present
echo "run: owner key $key; hw at $(command -v hw); node at $(command -v node); in $(pwd)"
printf 'service got %s\n' "$HW_MESSAGE_IDS" | hw send "$HW_FROM" - --thread "$HW_THREAD"
EOF
)
# bob's installed hw, from his project folder, with his bin first on PATH as a user's shell has it.
bob() { (cd "$WORK" && PATH="$AGENT/bin:$PATH" hwv "$@"); }

hwv note "refusal: install changes nothing while a watcher from another systemd unit runs for the account, and names how to stop it"
systemd-run --user --unit="$OTHER" --setenv=XDG_CONFIG_HOME="$AGENT" --setenv=XDG_STATE_HOME="$AGENT/state" \
  --setenv=HELLOWORLD_SERVER="$(hwv url)" "$(command -v node)" "$AGENT/bin/hw" watch --run "$REPLY" > /dev/null 2>&1
hwv assert "the other watcher holds bob's watch.lock" bash -c 'for _ in $(seq 50); do [ "$(hwv state bob watch.lock 2> /dev/null)" = "$(systemctl --user show -P MainPID "$1")" ] && exit 0; sleep 0.2; done; exit 1' _ "$OTHER"
bob expect 1 "^hw: hw watch already runs for $BOB \\(pid [0-9]+\\), not as its service, so hw changed nothing\\. It runs as the systemd user unit $OTHER\\.service; stop it with: systemctl --user disable --now $OTHER\\.service\\. Then run this again$" \
  cli bob --installed -- service install --run "$REPLY"
hwv assert "no unit file was written" test ! -e "$UNIT_FILE"
hwv assert "systemctl --user stop ends the other watcher" systemctl --user stop "$OTHER"

hwv note "install: one command writes the unit, starts it, and waits until it watches; systemd accepts it and it holds no owner key"
bob expect 0 "^installed $UNIT_FILE, and it runs \\(pid [0-9]+\\): $BOB answers its messages with hw watch --run $REPLY --cwd $WORK, through logout, reboot, crashes and relay restarts\\.
(What needs you goes to: desktop, where a test notice just went|Nothing tells you yet when something needs you: desktop notices do not work here)[^
]*hw notices lists it\\.
hw service status shows it, and hw log what it said\\. hw service uninstall removes it\\." \
  cli bob --installed -- service install --run "$REPLY"
cp "$UNIT_FILE" "$EVIDENCE/$UNIT"
hwv assert "the unit runs the installed hw in the project folder, and restarts on failure after 30 s" \
  grep -qzE "WorkingDirectory=$WORK.ExecStart=\"/[^\"]*/node\" \"$AGENT/bin/hw\" \"watch\" \"--run\" \"$REPLY\" \"--cwd\" \"$WORK\".*Restart=on-failure.RestartSec=30" "$UNIT_FILE"
hwv assert "the unit's PATH starts with bob's bin, as the shell's did" grep -q "^Environment=\"PATH=$AGENT/bin:" "$UNIT_FILE"
hwv assert "the unit file is mode 600" bash -c '[ "$(stat -c %a "$1")" = 600 ]' _ "$UNIT_FILE"
hwv assert "no owner key in the unit" bash -c '! grep -q HELLOWORLD_OWNER_KEY "$1"' _ "$UNIT_FILE"
hwv assert "systemd-analyze verify accepts the unit" systemd-analyze --user verify "$UNIT_FILE"
hwv assert "the unit is enabled" bash -c '[ "$(systemctl --user is-enabled "$UNIT")" = enabled ]'
hwv assert "the unit is active" becomes ActiveState active 10
hwv assert "the journal says watch is watching bob with the script" logged "Z watching $BOB with: $REPLY; at most 50 runs a UTC day, 600 s each"
MAIN=$(prop MainPID)
hwv expect 0 "^$MAIN$" state bob watch.lock
hwv assert "the watcher's environment has no owner key" bash -c '! tr "\0" "\n" < "/proc/$1/environ" | grep -q "^HELLOWORLD_OWNER_KEY="' _ "$MAIN"
bob expect 0 "^$UNIT: running, pid $MAIN, since [0-9-]+T[0-9:.]+Z
command: hw watch --run $REPLY --cwd $WORK
folder: $WORK
runs today: 0 of 50
file: $UNIT_FILE
last lines it printed:
.*watching $BOB" cli bob --installed -- service status

hwv note "reply: a message to bob gets the script's reply while the unit runs, with hw and node from the unit's PATH"
ID=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "hello, service")")
hwv assert "the journal shows the run, the reply and the ack" logged "Z run 1/50 today: thread t_[a-z0-9]+ from $ALICE, message $ID.run: owner key absent; hw at $AGENT/bin/hw; node at /[^ ]*/node; in $WORK.*Z done, acked $ID"
hwv expect 0 "\"from\": \"$BOB\",.*\"origin\": \"agent\",.*\"body\": \"service got $ID.n\"" cli alice -- inbox --json

hwv note "relay-restart: watch rides out a restart of the relay, and systemd does not restart the unit"
hwv expect 0 '^restarted: pid [0-9]+ stopped, pid [0-9]+ listens on http://127\.0\.0\.1:[0-9]+$' restart
hwv assert "the journal says watch could not reach the relay and tries again" logged "Z cannot reach http://127\.0\.0\.1:[0-9]+/?: [A-Za-z_]+; trying again in 1 s"
ID2=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "still there after the restart?")")
hwv assert "the same watcher answers it" logged "Z done, acked $ID2" 30
hwv expect 0 "\"body\": \"service got $ID2.n\"" cli alice -- inbox --json
hwv assert "the unit kept its main pid and never restarted" bash -c '[ "$(prop MainPID)" = "$1" ] && [ "$(prop NRestarts)" = 0 ]' _ "$MAIN"

hwv note "crash: the unit starts a killed watcher again after 30 s, and it takes over the dead watcher's lock"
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
bob expect 1 "^$UNIT: not running
command: hw watch --run $REPLY --cwd $WORK" cli bob --installed -- service status

hwv note "restart: hw service restart starts the stopped service, and waits until it watches"
bob expect 0 "^restarted $UNIT: pid [0-9]+$" cli bob --installed -- service restart
hwv assert "the unit is active" becomes ActiveState active 10
hwv expect 0 "^$(prop MainPID)$" state bob watch.lock

hwv note "reinstall: install with other options replaces the service and restarts it"
BEFORE=$(prop MainPID)
bob expect 0 "^installed $UNIT_FILE, and it runs \\(pid [0-9]+\\): $BOB answers its messages with hw watch --run $REPLY --cwd $WORK --max-runs 7 --timeout 30," \
  cli bob --installed -- service install --run "$REPLY" --max-runs 7 --timeout 30
hwv assert "the unit has the new options" grep -q "\"--max-runs\" \"7\" \"--timeout\" \"30\"" "$UNIT_FILE"
hwv assert "a new watcher runs" bash -c '[ "$(prop MainPID)" != "$1" ] && ! kill -0 "$1" 2> /dev/null' _ "$BEFORE"
hwv assert "the journal says watching with the new limits" logged "Z watching $BOB with: $REPLY; at most 7 runs a UTC day, 30 s each"
bob expect 0 "runs today: [0-9]+ of 7" cli bob --installed -- service status
ID5=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "after the reinstall?")")
hwv assert "the new watcher answers it" logged "Z done, acked $ID5" 30

hwv note "installer: rerunning the installer while the service runs says to restart it"
hwv expect 0 "this account's hw service still runs the hw from before; to have it run this one: hw service restart$" install bob --no-skill

hwv note "uninstall: removes the unit and stops watch; the account and its logs stay; a second uninstall is fine"
LAST=$(prop MainPID)
bob expect 0 "^removed $UNIT_FILE: $BOB no longer answers on its own" cli bob --installed -- service uninstall
hwv assert "the unit file is gone" test ! -e "$UNIT_FILE"
hwv assert "systemd no longer knows the unit" bash -c '[ "$(prop LoadState)" = not-found ]'
hwv assert "the watcher is gone" bash -c '! kill -0 "$1" 2> /dev/null' _ "$LAST"
hwv expect 1 "^no file watch.lock" state bob watch.lock
hwv expect 0 "service got $ID5" cli bob --installed -- log
bob expect 0 "^no service for $BOB; to make one: hw service install --claude \\(or --codex, --copilot, --run <command>\\)\\. There is nothing to remove$" \
  cli bob --installed -- service uninstall
bob expect 1 "^no service for $BOB" cli bob --installed -- service status

hwv verdict
