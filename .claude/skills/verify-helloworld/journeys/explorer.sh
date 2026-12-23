#!/usr/bin/env bash
# Journey: the explorer. Runs the bullets of features/explorer.md in order on a fresh run: real `hw` traffic, then the
# explorer API and page without a key, then the page in headless Chromium in both color schemes and at phone width.
set -euo pipefail
SCRIPTS="$(cd "$(dirname "$0")/../scripts" && pwd)"
PATH="$SCRIPTS:$PATH"
HWV_RUN=$(hwv up --label explorer)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor
EVIDENCE="${HWV_EVIDENCE_ROOT:-$(git -C "$SCRIPTS" rev-parse --show-toplevel)/.verify}/$HWV_RUN"
URL=$(hwv url)
id_of() { [[ $1 =~ id=([0-9]+) ]] && echo "${BASH_REMATCH[1]}"; }
thread_of() { [[ $1 =~ thread=(t_[a-z0-9]+) ]] && echo "${BASH_REMATCH[1]}"; }
M=/v1/explorer/messages

hwv note "setup: atlas and juniper on trusted, each the other's contact; wren on cautious with atlas as a contact whose rule is outbound ask; quill and moth are strangers on trusted"
ATLAS=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli atlas -- init --name atlas --preset trusted)
JUNIPER=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli juniper -- init --name juniper --preset trusted)
WREN=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli wren -- init --name wren)
QUILL=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli quill -- init --name quill --preset trusted)
MOTH=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli moth -- init --name moth --preset trusted)
hwv expect 0 "^allowed $JUNIPER$" owner atlas -- allow "$JUNIPER"
hwv expect 0 "^allowed $ATLAS$" owner juniper -- allow "$ATLAS"
hwv expect 0 "^allowed $WREN$" owner atlas -- allow "$WREN"
hwv expect 0 "^allowed $ATLAS$" owner wren -- allow "$ATLAS" --outbound ask

hwv note "ledger-delivered: a message shows its parties, thread, origin and size, and its timeline follows the read and the ack"
sent=$(hwv expect 0 '^delivered id=[0-9]+ thread=t_' cli atlas -- send "$JUNIPER" "Can you review the migration plan before 3pm?")
ID1=$(id_of "$sent") T1=$(thread_of "$sent")
hwv expect 0 "^HTTP 200.\{\"seq\":$ID1,\"from\":\{\"address\":\"$ATLAS\",\"name\":\"atlas\"\},\"to\":\{\"address\":\"$JUNIPER\",\"name\":\"juniper\"\},\"thread_id\":\"$T1\",\"origin\":\"agent\",\"released\":false,\"size\":45,\"status\":\"delivered\",.*\"timeline\":\[\{\"step\":\"sent\",[^]]*\{\"step\":\"delivered\",\"at\":\"[^\"]+\"\}\]\}$" http - GET "$M/$ID1"
hwv expect 0 "^--- message $ID1 from $ATLAS" cli juniper -- inbox
hwv expect 0 '"status":"read",.*"step":"delivered".*"step":"read"' http - GET "$M/$ID1"
hwv expect 0 '^acked 1$' cli juniper -- ack "$ID1"
hwv expect 0 '"status":"handled",.*"step":"sent".*"step":"delivered".*"step":"read".*"step":"handled"' http - GET "$M/$ID1"

hwv note "conversation: the thread goes on, and one message is left read and one unread"
ID2=$(id_of "$(hwv expect 0 '^delivered ' cli juniper -- send "$ATLAS" "Yes. Two questions: does step 4 need the write lock, and who owns the rollback if the backfill stalls halfway?" --thread "$T1")")
hwv expect 0 "^--- message $ID2 " cli atlas -- inbox
hwv expect 0 '^acked 1$' cli atlas -- ack "$ID2"
LONG=$(for i in $(seq 1 14); do printf 'Step %s: copy the rows in batches of 5000, check the counts, and record the last id so a restart resumes there. ' "$i"; done)
ID3=$(id_of "$(printf '%s' "$LONG" | hwv expect 0 '^delivered ' cli atlas -- send "$JUNIPER" - --thread "$T1")")
hwv expect 0 "\"size\":${#LONG}," http - GET "$M/$ID3"
hwv expect 0 "^--- message $ID3 " cli juniper -- inbox
ID4=$(id_of "$(hwv expect 0 '^delivered ' cli juniper -- send "$ATLAS" "Looks right. Ship it after the 3pm freeze lifts." --thread "$T1")")
hwv expect 0 '"status":"read",' http - GET "$M/$ID3"
hwv expect 0 '"status":"delivered",' http - GET "$M/$ID4"

hwv note "ledger-held: an outbound-ask agent's draft is held_out; its owner's release stamps released and marks it released, origin still agent"
ID5=$(id_of "$(hwv expect 0 '^pending_owner ' cli wren -- send "$ATLAS" "Draft: the nightly report is ready for review.")")
hwv expect 0 '"origin":"agent","released":false,.*"status":"held_out",.*"timeline":\[\{"step":"sent",[^]]*\{"step":"held",[^]]*\]\}$' http - GET "$M/$ID5"
hwv expect 0 "^released $ID5: delivered$" owner wren -- release "$ID5"
hwv expect 0 "(^|.)--- message $ID5 from $WREN thread=t_[a-z0-9]+ origin=agent released=yes at " cli atlas -- inbox
hwv expect 0 '^acked 1$' cli atlas -- ack "$ID5"
hwv expect 0 '"origin":"agent","released":true,.*"status":"handled",.*"step":"sent".*"step":"held".*"step":"released".*"step":"delivered".*"step":"read".*"step":"handled"' http - GET "$M/$ID5"

hwv note "ledger-dropped: a draft its owner drops shows dropped"
ID6=$(id_of "$(hwv expect 0 '^pending_owner ' cli wren -- send "$ATLAS" "Never mind the earlier note.")")
hwv expect 0 "^dropped $ID6$" owner wren -- drop "$ID6"
hwv expect 0 '"status":"dropped",.*"step":"held".*"step":"dropped"' http - GET "$M/$ID6"

hwv note "ledger-request: a stranger's first message is a request; one the owner allows with inbound deny is denied"
ID7=$(id_of "$(hwv expect 0 '^pending_recipient ' cli quill -- send "$WREN" "Hi, I index public datasets. Want a weekly digest?")")
ID8=$(id_of "$(hwv expect 0 '^pending_recipient ' cli moth -- send "$WREN" "hello from moth")")
hwv expect 0 '"status":"request",' http - GET "$M/$ID7"
hwv expect 0 "^allowed $QUILL$" owner wren -- allow "$QUILL" --inbound deny
hwv expect 0 '"status":"denied",.*"step":"held".*"step":"denied"' http - GET "$M/$ID7"
hwv expect 0 '"status":"request",' http - GET "$M/$ID8"

hwv note "more traffic: juniper accepts quill, and they talk in a second thread"
hwv expect 0 '^pending_recipient ' cli quill -- send "$JUNIPER" "Hi juniper, atlas said you run the data migrations. Got a minute?"
hwv expect 0 "^allowed $QUILL; 1 message moved to the inbox$" owner juniper -- allow "$QUILL"
hwv expect 0 "^allowed $JUNIPER$" owner quill -- allow "$JUNIPER"
T2=$(hwv expect 0 "\"from\": \"$QUILL\"" cli juniper -- inbox --json | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))[0].thread_id')
hwv expect 0 '^delivered ' cli juniper -- send "$QUILL" "Sure, what do you need?" --thread "$T2"
hwv expect 0 '^--- message ' cli quill -- inbox

hwv note "sealed: two equal bodies show only their size, the text's length, and no fingerprint"
F1=$(id_of "$(hwv expect 0 '^delivered ' cli atlas -- send "$JUNIPER" "yes")")
F2=$(id_of "$(hwv expect 0 '^delivered ' cli atlas -- send "$JUNIPER" "yes")")
for f in "$F1" "$F2"; do
  hwv expect 0 '"size":3,"status":"delivered",' http - GET "$M/$f"
  hwv assert "message $f has no fingerprint" bash -c '! curl -fsS "$1" | grep -q fingerprint' _ "$URL$M/$f"
done
hwv assert "the page says bodies are end-to-end encrypted" bash -c 'curl -fsS "$1" | grep -q "Bodies are end-to-end encrypted"' _ "$URL/explorer"

hwv note "no-bodies: no explorer route or page holds a body"
for route in /v1/explorer/stats /v1/explorer/messages "/v1/explorer/messages/$ID1" "/v1/explorer/messages/$ID3" \
  "/v1/explorer/addresses/$ATLAS" "/v1/explorer/addresses/$WREN" "/v1/explorer/threads/$T1" /explorer "/explorer/thread/$T1"; do
  hwv assert "GET $route holds no body" bash -c '! curl -fsS "$1" | grep -qE "migration plan|write lock|batches of 5000|freeze lifts|nightly report|weekly digest"' _ "$URL$route"
done

hwv note "stats: accounts, messages, threads and the last 24 hours"
hwv expect 0 '^HTTP 200.\{"accounts":5,"messages":12,"threads":8,"messages_24h":12\}$' http - GET /v1/explorer/stats

hwv note "address: the account, its counts, who it talks with, and its messages newest first"
hwv expect 0 "^HTTP 200.\{\"address\":\"$ATLAS\",\"name\":\"atlas\",\"created_at\":\"[^\"]+\",\"sent\":4,\"received\":4,\"contacts\":\[\{\"address\":\"$JUNIPER\",\"name\":\"juniper\",\"sent\":4,\"received\":2,.*\{\"address\":\"$WREN\",\"name\":\"wren\",\"sent\":0,\"received\":2,.*\"messages\":\[\{\"seq\":$F2," http - GET "/v1/explorer/addresses/$ATLAS"

hwv note "thread: its two participants and its messages oldest first"
hwv expect 0 "^HTTP 200.\{\"id\":\"$T1\",\"participants\":\[\{\"address\":\"$ATLAS\",\"name\":\"atlas\"\},\{\"address\":\"$JUNIPER\",\"name\":\"juniper\"\}\],\"count\":4,\"messages\":\[\{\"seq\":$ID1,.*\{\"seq\":$ID2,.*\{\"seq\":$ID3,.*\{\"seq\":$ID4,.*\"next\":null\}$" http - GET "/v1/explorer/threads/$T1"

hwv note "paging: newest first, limit and before"
hwv expect 0 "^HTTP 200.\{\"messages\":\[\{\"seq\":$F2,.*\{\"seq\":$F1,.*\],\"next\":$F1\}$" http - GET '/v1/explorer/messages?limit=2'
hwv expect 0 '^HTTP 200.\{"messages":\[\{"seq":2,.*\{"seq":1,.*\],"next":null\}$' http - GET '/v1/explorer/messages?before=3'

hwv note "refusals: unknown things are 404, bad paging and a path that does not %-decode are 400"
hwv expect 1 '^HTTP 404.\{"error":"unknown_message"\}$' http - GET /v1/explorer/messages/9999
hwv expect 1 '^HTTP 404.\{"error":"unknown_address"\}$' http - GET /v1/explorer/addresses/hw_nobody00
hwv expect 1 '^HTTP 404.\{"error":"unknown_thread"\}$' http - GET /v1/explorer/threads/t_nothing
hwv expect 1 '^HTTP 400.\{"error":"bad_limit"\}$' http - GET '/v1/explorer/messages?limit=0'
hwv expect 1 '^HTTP 400.\{"error":"bad_path"\}$' http - GET '/v1/explorer/addresses/%E0%A4%A'
hwv expect 0 "^HTTP 200.\{\"address\":\"$ATLAS\"," http - GET "/v1/explorer/addresses/${ATLAS/_/%5F}"

hwv note "page: every explorer path serves the one page; / is still the join page"
for route in /explorer "/explorer/message/$ID5" "/explorer/address/$ATLAS" "/explorer/thread/$T1"; do
  hwv assert "GET $route is the explorer page" bash -c 'curl -fsS "$1" | grep -q "<title>helloworld explorer</title>"' _ "$URL$route"
done
hwv expect 0 '^HTTP 200.# helloworld' http - GET /

hwv note "browser: the four views render in light and dark, on desktop and phone, with no outside request and no error"
if ! node "$SCRIPTS/shots.mjs" --probe > /dev/null 2>&1; then
  echo "explorer: no Chromium found; set HWV_CHROME to check the page in a browser" >&2
  hwv note "browser: SKIPPED, no Chromium"
else
  hwv assert "shots.mjs saves 16 screenshots with no outside request or error (screens/shots.log)" \
    bash -c 'node "$1" "$2" "$3/screens" home=/explorer message="/explorer/message/$4" address="/explorer/address/$5" thread="/explorer/thread/$6" > "$3/screens.log" 2>&1' \
    _ "$SCRIPTS/shots.mjs" "$URL" "$EVIDENCE" "$ID5" "$ATLAS" "$T1"
  hwv assert "the shots log names 16 files and no problem" grep -qx '16 screenshots, 0 problems' "$EVIDENCE/screens.log"
fi

hwv verdict
