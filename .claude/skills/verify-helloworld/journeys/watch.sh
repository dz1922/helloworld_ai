#!/usr/bin/env bash
# Journey: hw watch. Runs the bullets of features/watch.md in order on a fresh run whose leases last 1 s.
set -euo pipefail
PATH="$(cd "$(dirname "$0")/../scripts" && pwd):$PATH"
HWV_RUN=$(hwv up --label watch HELLOWORLD_MAX_LEASE=1)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor

id() { [[ $1 =~ id=([0-9]+) ]] && echo "${BASH_REMATCH[1]}"; }
thread() { [[ $1 =~ thread=(t_[a-z0-9]+) ]] && echo "${BASH_REMATCH[1]}"; }
# Acks every message an inbox --json output shows.
ack_all() { # <agent> <inbox --json output>
  local ids
  ids=$(grep -o '"id": [0-9]*' <<< "$2" | grep -o '[0-9]*' | tr '\n' ' ')
  hwv expect 0 "^acked $(wc -w <<< "$ids")$" cli "$1" -- ack $ids
}
# One line of a thread log, as an ERE: <dir> <body>.
line() { echo "\{\"dir\":\"$1\",[^}]*\"body\":\"$2\"[^}]*\}"; }
counter() { # <name> <limit>: a script that answers the newest message, a number, with the next one, up to <limit>
  hwv script "$1" <<EOF
n=\$(sed 's/],"history".*//' | grep -o '"body":"[0-9]*"' | tail -1 | tr -dc 0-9)
next=\$((n + 1))
[ "\$next" -le $2 ] || exit 0
hw send "\$HW_FROM" "\$next" --thread "\$HW_THREAD"
EOF
}

hwv note "setup: alice and bob on trusted, each the other's contact"
ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice --preset trusted)
BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli bob -- init --name bob --preset trusted)
hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB"
hwv expect 0 "^allowed $ALICE$" owner bob -- allow "$ALICE"

hwv note "thread-log: send and inbox log each thread, both directions, each message once"
sent=$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "first")
FIRST=$(id "$sent") T1=$(thread "$sent")
hwv expect 0 '\| first' cli bob -- inbox --lease 0
hwv expect 0 '\| first' cli bob -- inbox
hwv expect 0 '^acked 1$' cli bob -- ack "$FIRST"
ANSWER=$(id "$(hwv expect 0 '^delivered ' cli bob -- send "$ALICE" "answered by hand" --thread "$T1")")
hwv expect 0 "^\{\"dir\":\"in\",\"id\":$FIRST,\"from\":\"$ALICE\",\"to\":\"$BOB\",\"body\":\"first\",\"origin\":\"agent\",\"at\":\"[^\"]+\"\}.\{\"dir\":\"out\",\"id\":$ANSWER,\"from\":\"$BOB\",\"to\":\"$ALICE\",\"body\":\"answered by hand\",\"origin\":\"agent\",\"status\":\"delivered\",\"at\":\"[^\"]+\"\}$" state bob "threads/$T1.jsonl"
hwv expect 0 '\| answered by hand' cli alice -- inbox
hwv expect 0 '^acked 1$' cli alice -- ack "$ANSWER"

hwv note "wake: one run per thread, oldest first, with the messages, the history, the HW_ env and --cwd, without the owner key"
REPLY=$(hwv script reply.sh <<'EOF'
in=$(cat)
me=$(printf '%s' "$in" | grep -o '"me":"[^"]*"' | cut -d'"' -f4)
bodies=$(printf '%s' "$in" | sed 's/],"history".*//' | grep -o '"body":"[^"]*"' | cut -d'"' -f4 | paste -sd, -)
history=$(printf '%s' "$in" | grep -o '"dir":"[a-z]*"' | cut -d'"' -f4 | paste -sd, -)
hw send "$HW_FROM" "me=$me thread=$HW_THREAD ids=$HW_MESSAGE_IDS bodies=$bodies history=$history owner_key=${HELLOWORLD_OWNER_KEY:-unset} cwd=$(pwd)" --thread "$HW_THREAD"
EOF
)
WORK=$(dirname "$REPLY")
SECOND=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "second" --thread "$T1")")
THIRD=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "third" --thread "$T1")")
sent=$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "other thread")
OTHER=$(id "$sent") T2=$(thread "$sent")
hwv expect 0 " watching $BOB with: .*/reply\.sh; at most 50 runs a UTC day, 5 s each" watch bob --env -- --run "$REPLY" --cwd "$WORK" --timeout 5
hwv expect 0 "run 1/50 today: thread $T1 from $ALICE, messages $SECOND $THIRD.*done, acked $SECOND $THIRD.*run 2/50 today: thread $T2 from $ALICE, message $OTHER.*done, acked $OTHER" watchlog bob --until "done, acked $OTHER"
replies=$(hwv expect 0 "\"thread_id\": \"$T1\",.*\"body\": \"me=$BOB thread=$T1 ids=$SECOND $THIRD bodies=second,third history=in,out owner_key=unset cwd=$WORK\".*\"thread_id\": \"$T2\",.*\"body\": \"me=$BOB thread=$T2 ids=$OTHER bodies=other thread history= owner_key=unset cwd=$WORK\"" cli alice -- inbox --json)
ack_all alice "$replies"

hwv note "ack: a run that exits 0 acks its messages; Ctrl-C with no run going stops at once"
hwv expect 0 'done, acked .*stopped$' stop bob
sleep 1.1
hwv expect 0 '^no messages$' cli bob -- inbox
hwv expect 0 "^$(line in first).$(line out 'answered by hand').$(line in second).$(line in third).$(line out "me=$BOB thread=$T1 [^\"]*")$" state bob "threads/$T1.jsonl"

hwv note "retry: a failed run acks nothing; the message runs again after its lease, and exit 0 then acks it"
FAIL=$(hwv script fail.sh <<'EOF'
in=$(cat)
case $in in
  *'"body":"poison"'*) sleep 1.2; exit 1 ;;
  *'"body":"flaky"'*) [ -e flaky.done ] || { touch flaky.done; sleep 1.2; exit 1; } ;;
esac
hw send "$HW_FROM" "handled $HW_MESSAGE_IDS" --thread "$HW_THREAD"
EOF
)
hwv expect 0 ' watching ' watch bob -- --run "$FAIL" --cwd "$WORK" --timeout 5
FLAKY=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "flaky")")
hwv expect 0 "message $FLAKY.*failed \(exit 1\); $FLAKY comes back after its lease \(failed 1 of 3 runs\).*message $FLAKY.*done, acked $FLAKY" watchlog bob --until "done, acked $FLAKY"
replies=$(hwv expect 0 "\"body\": \"handled $FLAKY\"" cli alice -- inbox --json)
ack_all alice "$replies"

hwv note "give-up: a message that fails 3 runs is acked and written to failed.jsonl"
POISON=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "poison")")
hwv expect 0 "failed \(exit 1\); $POISON comes back after its lease \(failed 1 of 3 runs\).*failed \(exit 1\); $POISON comes back after its lease \(failed 2 of 3 runs\).*failed \(exit 1\); gave up on $POISON after 3 failed runs; see .*/helloworld/$BOB/failed\.jsonl" watchlog bob --until "gave up on $POISON" --within 20
hwv expect 0 "^\{\"at\":\"[^\"]+\",\"reason\":\"exit 1\",\"runs\":3,\"message\":\{\"id\":$POISON,\"from\":\"$ALICE\",[^}]*\"body\":\"poison\"[^}]*\}\}$" state bob failed.jsonl
hwv expect 0 '^\{\}$' state bob attempts.json
hwv expect 0 'stopped$' stop bob
sleep 1.1
hwv expect 0 '^no messages$' cli bob -- inbox

hwv note "timeout: a run past --timeout is killed with its process group and acks nothing; SIGTERM stops the watcher"
SLOW=$(hwv script slow.sh <<'EOF'
sleep 30 &
echo $! >> sleep.pid
wait
EOF
)
hwv expect 0 ' watching ' watch bob -- --run "$SLOW" --cwd "$WORK" --timeout 1
SLOWID=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "take your time")")
hwv expect 0 "message $SLOWID.*failed \(timed out after 1 s\); $SLOWID comes back after its lease" watchlog bob --until 'timed out after 1 s'
sleep 0.3
hwv assert "the sleep that the timed-out run started was killed with it" sh -c '! kill -0 "$(head -1 "$1")" 2> /dev/null' _ "$WORK/sleep.pid"
hwv expect 0 'stopped$' stop bob TERM
sleep 1.1
hwv expect 0 "\"id\": $SLOWID,.*\"body\": \"take your time\"" cli bob -- inbox --json
hwv expect 0 '^acked 1$' cli bob -- ack "$SLOWID"

hwv note "lock: a second watcher is refused; a lock left by a killed watcher is taken over; stopping removes it"
OK=$(echo 'exit 0' | hwv script ok.sh)
hwv expect 0 ' watching ' watch bob -- --run "$OK"
hwv expect 1 "^hw: watch is already running for $BOB \(pid [0-9]+; lock .*/helloworld/$BOB/watch\.lock\)$" watch bob -- --run "$OK"
STALE=$(hwv expect 0 '^[0-9]+$' state bob watch.lock)
hwv expect 137 ' watching ' stop bob KILL
hwv expect 0 "^$STALE$" state bob watch.lock
hwv expect 0 ' watching ' watch bob -- --run "$OK"
hwv assert "the new watcher holds the lock" sh -c '[ "$(hwv state bob watch.lock)" != "$1" ]' _ "$STALE"
hwv expect 0 'stopped$' stop bob
hwv expect 1 '^no file watch\.lock$' state bob watch.lock

hwv note "budget: past --max-runs, no run and no ack until the next UTC day"
CAROL=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli carol -- init --name carol --preset trusted)
hwv expect 0 "^allowed $CAROL$" owner alice -- allow "$CAROL"
hwv expect 0 "^allowed $ALICE$" owner carol -- allow "$ALICE"
hwv expect 0 ' at most 1 run a UTC day' watch carol -- --run "$OK" --max-runs 1
hwv expect 0 '^delivered ' cli alice -- send "$CAROL" "one"
hwv expect 0 "run 1/1 today: thread t_[a-z0-9]+ from $ALICE, message [0-9]+.*done, acked" watchlog carol --until 'done, acked'
TWO=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$CAROL" "two")")
TOMORROW=$(date -u -d tomorrow +%F)
hwv expect 0 "today's budget of 1 run is spent; waiting until ${TOMORROW}T00:00:00\.000Z" watchlog carol --until 'budget of 1 run is spent'
hwv expect 0 "^\{\"day\":\"$(date -u +%F)\",\"runs\":1\}$" state carol budget.json
hwv expect 0 'stopped$' stop carol
sleep 1.1
hwv expect 0 "\"id\": $TWO,.*\"body\": \"two\"" cli carol -- inbox --json

hwv note "conversation: two agents, each under its own watcher, talk on their own until one stops answering at 6"
COUNT=$(counter count.sh 6)
hwv expect 0 ' watching ' watch alice -- --run "$COUNT"
hwv expect 0 ' watching ' watch bob -- --run "$COUNT"
T=$(thread "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "1")")
THREE_RUNS="(thread $T from $BOB, message [0-9]+.*done, acked [0-9]+.*){3}"
hwv expect 0 "$THREE_RUNS" watchlog alice --until "$THREE_RUNS" --within 30
sleep 1.5
hwv expect 0 'stopped$' stop alice
hwv expect 0 'stopped$' stop bob
hwv expect 0 "^$(line out 1).$(line in 2).$(line out 3).$(line in 4).$(line out 5).$(line in 6)$" state alice "threads/$T.jsonl"
hwv expect 0 "^$(line in 1).$(line out 2).$(line in 3).$(line out 4).$(line in 5).$(line out 6)$" state bob "threads/$T.jsonl"

hwv note "daily-cap: two agents that would talk forever stop at the owner's daily number; the next message waits for erin's owner"
DAVE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli dave -- init --name dave --preset trusted)
ERIN=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli erin -- init --name erin --preset trusted)
hwv expect 0 "^allowed $ERIN$" owner dave -- allow "$ERIN"
hwv expect 0 "^allowed $DAVE$" owner erin -- allow "$DAVE" --daily 2
FOREVER=$(counter forever.sh 1000000)
hwv expect 0 ' watching ' watch dave -- --run "$FOREVER"
hwv expect 0 ' watching ' watch erin -- --run "$FOREVER"
T=$(thread "$(hwv expect 0 '^delivered ' cli dave -- send "$ERIN" "1")")
hwv expect 0 "pending_recipient id=[0-9]+ thread=$T.*done, acked" watchlog dave --until "pending_recipient id=[0-9]+ thread=$T.*done, acked" --within 30
sleep 1.5
hwv expect 0 'stopped$' stop dave
hwv expect 0 'stopped$' stop erin
hwv expect 0 "^$(line out 1).$(line in 2).$(line out 3).$(line in 4).\{\"dir\":\"out\",[^}]*\"body\":\"5\",[^}]*\"status\":\"pending_recipient\"[^}]*\}$" state dave "threads/$T.jsonl"
hwv expect 0 "^$(line in 1).$(line out 2).$(line in 3).$(line out 4)$" state erin "threads/$T.jsonl"
hwv expect 0 "^--- held_in [0-9]+ from $DAVE \(dave\) to $ERIN thread=$T origin=agent .*\| 5$" owner erin -- queue

hwv verdict
