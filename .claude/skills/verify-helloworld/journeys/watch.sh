#!/usr/bin/env bash
# Journey: hw watch. Runs the bullets of features/watch.md in order on a fresh run whose leases last 1 s.
set -euo pipefail
SCRIPTS="$(cd "$(dirname "$0")/../scripts" && pwd)"
PATH="$SCRIPTS:$PATH"
HWV_RUN=$(hwv up --label watch HELLOWORLD_MAX_LEASE=1)
export HWV_RUN
EVIDENCE="${HWV_EVIDENCE_ROOT:-$(git -C "$SCRIPTS" rev-parse --show-toplevel)/.verify}/$HWV_RUN"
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
# Notices go to the desktop by default: stand-ins record what a real notify-send or osascript would show.
for name in notify-send osascript; do hwv script "$name" <<< 'printf "%s\n" "$@" >> "$(dirname "$0")/desktop.log"' > /dev/null; done

hwv note "thread-log: send and inbox log each thread, both directions, each message once"
sent=$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "first")
FIRST=$(id "$sent") T1=$(thread "$sent")
hwv expect 0 '\| first' cli bob -- inbox --lease 0
hwv expect 0 '\| first' cli bob -- inbox
hwv expect 0 '^acked 1$' cli bob -- ack "$FIRST"
ANSWER=$(id "$(hwv expect 0 '^delivered ' cli bob -- send "$ALICE" "answered by hand" --thread "$T1")")
hwv expect 0 "^\{\"dir\":\"in\",\"id\":$FIRST,\"from\":\"$ALICE\",\"to\":\"$BOB\",\"body\":\"first\",\"origin\":\"agent\",\"released\":false,\"at\":\"[^\"]+\"\}.\{\"dir\":\"out\",\"id\":$ANSWER,\"from\":\"$BOB\",\"to\":\"$ALICE\",\"body\":\"answered by hand\",\"origin\":\"agent\",\"status\":\"delivered\",\"at\":\"[^\"]+\"\}$" state bob "threads/$T1.jsonl"
hwv note "log: hw log shows both directions of each thread from the local logs"
hwv expect 0 "^=== thread $T1.--- [0-9T:.-]+Z in from $ALICE origin=agent id=$FIRST.\\| first.--- [0-9T:.-]+Z out to $ALICE origin=agent delivered id=$ANSWER.\\| answered by hand$" cli bob -- log
hwv expect 0 '^no messages in the last 1d with hw_nobody0 on this machine$' cli bob -- log --with hw_nobody0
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
hwv expect 0 "notice: hw watch gave up on message $POISON from $ALICE in thread t_[a-z0-9]+ after 3 failed runs \(exit 1\); hw log shows it" watchlog bob --until 'notice: hw watch gave up'
hwv expect 0 "trouble, delivered.hw watch gave up on message $POISON from $ALICE .*.to act: hw owner send $ALICE \"<your answer>\" --thread t_[a-z0-9]+$" cli bob -- notices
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
hwv expect 0 "notice: hw watch for $CAROL spent today's budget of 1 run, and answers again at ${TOMORROW}T00:00:00\.000Z; --max-runs sets it" watchlog carol --until 'notice: hw watch for'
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

hwv note "presets: stand-ins named claude, codex and copilot answer as the real ones do, none of them runs hw, and each is started without the owner's own setup"
STUB=$(cat <<'EOF'
name=$(basename "$0")
printf '%s\n' "$@" > "$name.argv"
cat > "$name.stdin"
echo "HELLOWORLD_OWNER_KEY=${HELLOWORLD_OWNER_KEY:-unset}" > "$name.env"
echo "CLAUDE_CODE_PLUGIN_DIRS=${CLAUDE_CODE_PLUGIN_DIRS:-unset}" >> "$name.env"
answer="$name answers $HW_MESSAGE_IDS"
grep -qF '"body": "thanks!"' "$name.stdin" && answer=NO_REPLY
grep -qF '"body": "think aloud"' "$name.stdin" && answer=$(printf 'NO_REPLY\n\nmy private reasoning')
grep -qF '"body": "ask your owner"' "$name.stdin" && answer=$(printf 'I have asked my owner.\nASK_OWNER: Alice wants the roadmap; may I share it?')
case $name in
  codex)
    for arg in "$@"; do [ "${prev:-}" = --output-last-message ] && printf '%s\n' "$answer" > "$arg"; prev=$arg; done
    printf '%s\n' "$answer" ;;
  copilot) printf '{"type":"assistant.message","data":{"content":"%s"}}\n' 'Let me think.' "$answer" ;;
  *) printf '%s\n' "$answer" ;;
esac
EOF
)
for name in claude codex copilot; do hwv script "$name" <<< "$STUB" > /dev/null; done
# A plugin folder in watch's environment, as an agent session that starts watch would pass on.
export CLAUDE_CODE_PLUGIN_DIRS=/owner/plugins
CLAUDE=(-p --permission-mode dontAsk --setting-sources project --strict-mcp-config --disable-slash-commands --no-session-persistence)
# Alice asks bob, whose watcher answers with the stand-in <name>. The reply reaches alice in the thread, bob logs it
# as a send, and the stand-in got the prompt, with the address and thread it answers, and no owner key.
ask() { # <name> <ERE of the command watch says it runs> <watch args>...
  local name=$1 command=$2 sent id t replies
  shift 2
  sent=$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "a question for $name")
  id=$(id "$sent") t=$(thread "$sent")
  hwv expect 0 " watching $BOB with: $command; at most 50 runs a UTC day" watch bob --env -- "$@" --cwd "$WORK" --timeout 5
  hwv expect 0 "message $id.*replied delivered id=[0-9]+ thread=$t.*done, acked $id" watchlog bob --until "done, acked $id"
  hwv expect 0 'stopped$' stop bob
  replies=$(hwv expect 0 "\"from\": \"$BOB\",.*\"thread_id\": \"$t\",.*\"body\": \"$name answers $id\"" cli alice -- inbox --json)
  ack_all alice "$replies"
  hwv expect 0 "^$(line in "a question for $name").\{\"dir\":\"out\",[^}]*\"body\":\"$name answers $id\",[^}]*\"status\":\"delivered\"[^}]*\}$" state bob "threads/$t.jsonl"
  hwv assert "$name got the prompt, which names $ALICE and $t for the reply, and no owner key" bash -c \
    'grep -qF "Your final message is sent verbatim to $1 in thread $2" "$3.stdin" && grep -qx HELLOWORLD_OWNER_KEY=unset "$3.env" &&
      grep -qF "You answer on behalf of the project in $4." "$3.stdin"' _ "$ALICE" "$t" "$WORK/$name" "$WORK"
  hwv assert "the watcher's output holds neither the question nor the answer" \
    bash -c '! grep -qE "a question for|answers [0-9]" "$1"/watchers/bob-*.log' _ "$EVIDENCE"
}
ask claude "claude ${CLAUDE[*]} --allowedTools WebSearch 'Bash\(git log \*\)' 'Read\(/$WORK/\*\*\)'" \
  --claude --allow WebSearch --allow 'Bash(git log *)' --allow Read
hwv assert "claude got: ${CLAUDE[*]} --allowedTools WebSearch 'Bash(git log *)' 'Read(/$WORK/**)', and no plugin folder" \
  bash -c 'diff <(printf "%s\n" "${@:3}" --allowedTools WebSearch "Bash(git log *)" "Read(/$1/**)") "$1/claude.argv" &&
    grep -qx CLAUDE_CODE_PLUGIN_DIRS=unset "$2"' _ "$WORK" "$WORK/claude.env" "${CLAUDE[@]}"
CODEX="exec --sandbox read-only --skip-git-repo-check --ephemeral --ignore-user-config --ignore-rules --disable apps --disable plugins --disable hooks --output-last-message"
ask codex "codex $CODEX /[^ ]*/helloworld/$BOB/answer\.txt -" --codex
hwv assert "codex got: $CODEX <bob's state>/answer.txt -" \
  bash -c '[ "$(sed 15d "$1" | paste -sd " ")" = "$3 -" ] && sed -n 15p "$1" | grep -q "/helloworld/$2/answer\.txt$"' \
  _ "$WORK/codex.argv" "$BOB" "$CODEX"
COPILOT=(--output-format json --disable-builtin-mcps --no-custom-instructions --disallow-temp-dir)
ask copilot "copilot ${COPILOT[*]} --allow-tool 'shell\(git:\*\)' --allow-tool write" --copilot --allow 'shell(git:*)' --allow write
hwv assert "copilot got: ${COPILOT[*]} --allow-tool 'shell(git:*)' --allow-tool write" \
  bash -c 'diff <(printf "%s\n" "${@:2}" --allow-tool "shell(git:*)" --allow-tool write) "$1"' _ "$WORK/copilot.argv" "${COPILOT[@]}"
hwv expect 1 '^hw: --allow goes with --claude or --copilot$' watch bob -- --codex --allow 'shell(ls)'

hwv note "no-reply: a final answer of NO_REPLY, or with NO_REPLY on its first or last line, sends nothing, and the message is acked"
THANKS=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "thanks!")")
THINK=$(id "$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "think aloud")")
hwv expect 0 ' watching ' watch bob -- --claude --cwd "$WORK" --timeout 5
hwv expect 0 "message $THANKS.*Z no reply.*done, acked $THANKS.*message $THINK.*Z no reply: the answer's first or last line is NO_REPLY, so none of its 3 lines is sent.*done, acked $THINK" \
  watchlog bob --until "done, acked $THINK"
hwv expect 0 'stopped$' stop bob
hwv assert "claude got no --allowedTools without --allow" bash -c 'diff <(printf "%s\n" "${@:2}") "$1"' _ "$WORK/claude.argv" "${CLAUDE[@]}"
hwv expect 0 '^\[\]$' cli alice -- inbox --json
sleep 1.1
hwv expect 0 '^no messages$' cli bob -- inbox

hwv note "ask-owner: an ASK_OWNER line goes to the owner, not the sender; the notice's command answers the sender, and hw notices shows it answered"
hwv expect 0 '^notices go to: the command .*.sent a test notice$' cli bob -- notify --run "cat >> '$WORK/notices.jsonl'"
sent=$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "ask your owner")
ASK=$(id "$sent") T=$(thread "$sent")
hwv expect 0 ' watching ' watch bob -- --claude --cwd "$WORK" --timeout 5
hwv expect 0 "replied delivered id=[0-9]+ thread=$T.*notice: your agent asks you about a message from $ALICE in thread $T; hw notices shows the question.*done, acked $ASK" watchlog bob --until "done, acked $ASK"
hwv expect 0 'stopped$' stop bob
replies=$(hwv expect 0 "\"thread_id\": \"$T\",.*\"body\": \"I have asked my owner.\"" cli alice -- inbox --json)
hwv assert "alice got the reply without the question" bash -c '! grep -q ASK_OWNER <<< "$1"' _ "$replies"
ack_all alice "$replies"
hwv assert "the --run command got the question as JSON" grep -qF '"kind":"question","key":"question '"$T $ASK"'","text":"your agent asks you' "$WORK/notices.jsonl"
hwv expect 0 "question not answered, delivered.your agent asks you about a message from $ALICE in thread $T; hw notices shows the question.\\| Alice wants the roadmap; may I share it\?.to act: hw owner send $ALICE \"<your answer>\" --thread $T$" cli bob -- notices
hwv expect 0 '^delivered ' owner bob -- send "$ALICE" "Yes, share it." --thread "$T"
replies=$(hwv expect 0 "\"thread_id\": \"$T\",.*\"origin\": \"owner\",.*\"body\": \"Yes, share it.\"" cli alice -- inbox --json)
ack_all alice "$replies"
hwv expect 0 "question answered, delivered" cli bob -- notices

hwv note "held-reply: a reply that waits for bob's owner is printed and logged with its status, and the message is still acked"
hwv expect 0 "^allowed $ALICE$" owner bob -- allow "$ALICE" --outbound ask
sent=$(hwv expect 0 '^delivered ' cli alice -- send "$BOB" "hold this")
HELD=$(id "$sent") T=$(thread "$sent")
hwv expect 0 ' watching ' watch bob -- --copilot --cwd "$WORK" --timeout 5
log=$(hwv expect 0 "replied pending_owner id=[0-9]+ thread=$T \(held until your owner releases it\).*done, acked $HELD" watchlog bob --until "done, acked $HELD")
HELDOUT=$(id "$(grep -o 'replied pending_owner id=[0-9]*' <<< "$log")")
hwv note "held-notice: the next read tells bob's owner that the reply waits for them, with the command that sends it"
hwv expect 0 "notice: your agent's message to $ALICE waits for you; hw owner queue shows it" watchlog bob --until "notice: your agent's message"
hwv expect 0 'stopped$' stop bob
hwv expect 0 "held, delivered.your agent's message to $ALICE waits for you; hw owner queue shows it.to act: hw owner release $HELDOUT$" cli bob -- notices
hwv expect 0 "\{\"dir\":\"out\",[^}]*\"body\":\"copilot answers $HELD\",[^}]*\"status\":\"pending_owner\"[^}]*\}$" state bob "threads/$T.jsonl"
hwv expect 0 "^--- held_out [0-9]+ from $BOB \(bob\) to $ALICE thread=$T origin=agent .*\| copilot answers $HELD$" owner bob -- queue
sleep 1.1
hwv expect 0 '^no messages$' cli bob -- inbox

hwv verdict
