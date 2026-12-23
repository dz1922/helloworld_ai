#!/usr/bin/env bash
# Journey: end-to-end encryption. Runs the bullets of features/encryption.md in order on a fresh run: what the relay
# stores while a message waits, what a reader opens, an old client, who may change keys, a relay that tampers or
# replays, a change of keys, and an owner on a machine without the keys.
set -euo pipefail
SCRIPTS="$(cd "$(dirname "$0")/../scripts" && pwd)"
PATH="$SCRIPTS:$PATH"
HWV_RUN=$(hwv up --label encryption)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor
EVIDENCE="${HWV_EVIDENCE_ROOT:-$(git -C "$SCRIPTS" rev-parse --show-toplevel)/.verify}/$HWV_RUN"
URL=$(hwv url)
DB=$(sed -n 's/^DB=//p' "$EVIDENCE/run.env")
AGENTS=$(dirname "$(dirname "$(dirname "$(hwv config atlas 2>/dev/null | sed -n 's/^path //p')")")")
FP='[0-9a-f]{4}(-[0-9a-f]{4}){3}'
id_of() { [[ $1 =~ id=([0-9]+) ]] && echo "${BASH_REMATCH[1]}"; }
# The relay's operator, writing to its own database while it runs.
operator() { node -e 'const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]); db.exec("PRAGMA busy_timeout = 5000"); db.prepare(process.argv[2]).run(...process.argv.slice(3));' "$DB" "$@"; }

hwv note "setup: atlas and juniper on trusted, each the other's contact; wren on cautious, a stranger to both"
ATLAS=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved.*.encryption keys saved to .*/keys\.json, fingerprint ' cli atlas -- init --name atlas --preset trusted)
JUNIPER=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli juniper -- init --name juniper --preset trusted)
WREN=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli wren -- init --name wren)
hwv expect 0 "^allowed $JUNIPER$" owner atlas -- allow "$JUNIPER"
hwv expect 0 "^allowed $ATLAS$" owner juniper -- allow "$ATLAS"

hwv note "sealed-at-rest: while messages wait, the database, its WAL and a deploy/backup.ts backup hold envelopes and no text"
ID1=$(id_of "$(hwv expect 0 '^pending_recipient ' cli atlas -- send "$WREN" "The vault code is 4417-SAPPHIRE-ORCHID, as promised.")")
ID2=$(id_of "$(hwv expect 0 '^delivered ' cli atlas -- send "$JUNIPER" "Second secret: 9921-TOPAZ-LANTERN.")")
hwv expect 0 '^\{"n":2\}$' db "SELECT count(*) AS n FROM messages WHERE sealed = 1"
hwv expect 0 '^\{"n":2\}$' db "SELECT count(*) AS n FROM messages WHERE json_extract(body, '\$.v') = 1 AND json_extract(body, '\$.from') = '$ATLAS' AND length(json_extract(body, '\$.sig')) = 86"
BACKUP=$(hwv expect 0 '/backups/helloworld-[0-9-]+\.db$' backup)
hwv assert "the backup holds both waiting messages" node -e '
const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: true });
process.exit(db.prepare("SELECT count(*) AS n FROM messages WHERE sealed = 1").get().n === 2 ? 0 : 1);' "$BACKUP"
hwv expect 0 'no file holds it$' rawgrep SAPPHIRE
hwv expect 0 'no file holds it$' rawgrep TOPAZ
hwv assert "the relay's log holds no body" bash -c '! grep -qE "SAPPHIRE|TOPAZ" "$1"' _ "$EVIDENCE/server.log"

hwv note "reader-opens: the recipient's hw verifies and opens the envelope, and pins the sender's keys"
hwv expect 0 "^--- message $ID2 from $ATLAS .*.\| Second secret: 9921-TOPAZ-LANTERN\." cli juniper -- inbox
hwv expect 0 '^acked 1$' cli juniper -- ack "$ID2"
hwv expect 0 "^$ATLAS inbound=allow outbound=allow daily=100 keys=$FP \(pinned\)$" cli juniper -- contacts

hwv note "owner-without-keys: an owner on a machine without keys.json sees that the text cannot be shown there, and still accepts"
mkdir -p "$AGENTS/laptop/helloworld"
cp "$AGENTS/wren/helloworld/config.json" "$AGENTS/wren/helloworld/owner.key" "$AGENTS/laptop/helloworld/"
hwv expect 0 "^--- request $ID1 from $ATLAS \(atlas\) .*.\(the text cannot be shown on this machine: it does not hold $WREN's private keys\)$" owner laptop -- queue
hwv expect 0 '"body": null' owner laptop -- queue --json
hwv expect 0 "^allowed $ATLAS; 1 message moved to the inbox$" owner laptop -- allow "$ATLAS"
hwv expect 0 "^--- message $ID1 from $ATLAS .*.\| The vault code is 4417-SAPPHIRE-ORCHID, as promised\." cli wren -- inbox
hwv expect 0 '^acked 1$' cli wren -- ack "$ID1"

hwv note "old-client: a body route without HW-Envelope is 426 with the update command; a plaintext body is refused"
hwv expect 1 "^HTTP 426.\{\"error\":\"upgrade_required: messages are end-to-end encrypted now; update hw with: curl -fsSL $URL/install\.sh \| sh\"\}$" http atlas GET /v1/inbox
hwv expect 1 '^HTTP 400.\{"error":"bad_envelope"\}$' http -H 'HW-Envelope: 1' atlas POST /v1/messages "{\"to\":\"$JUNIPER\",\"body\":\"plain text\"}"

hwv note "key-authority: the agent key registers keys only where there are none; replacing them needs the owner key"
OTHER=$(node -e 'const c = require("node:crypto"); const x = (t) => c.generateKeyPairSync(t).publicKey.export({ format: "jwk" }).x;
console.log(JSON.stringify({ enc: x("x25519"), sig: x("ed25519") }))')
hwv expect 1 '^HTTP 409.\{"error":"keys_registered"\}$' http atlas PUT /v1/keys "$OTHER"
hwv expect 1 '^HTTP 403.\{"error":"owner_only"\}$' http atlas PUT /v1/owner/keys "$OTHER"
hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM accounts WHERE address = '$ATLAS' AND enc_key != '$(node -p 'JSON.parse(process.argv[1]).enc' "$OTHER")'"

hwv note "relay-tampers: a body the relay's operator changed is rejected, never shown, acked and kept"
ID3=$(id_of "$(hwv expect 0 '^delivered ' cli atlas -- send "$JUNIPER" "Pay invoice 88 today.")")
operator "UPDATE messages SET body = json_set(body, '\$.ct', substr(json_extract(body, '\$.ct'), 1, 4) || CASE substr(json_extract(body, '\$.ct'), 5, 1) WHEN 'A' THEN 'B' ELSE 'A' END || substr(json_extract(body, '\$.ct'), 6)) WHERE id = ?" "$ID3"
hwv expect 0 "^--- message $ID3 from $ATLAS thread=t_[a-z0-9]{12} REJECTED: .*\. Not shown, and acknowledged so it does not come back; kept in .*/rejected\.jsonl.no other messages$" cli juniper -- inbox
hwv expect 0 "\"id\":$ID3," state juniper rejected.jsonl
hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages WHERE id = $ID3"

hwv note "sender-retries: the same envelope posted again gets the first answer and is stored once; another envelope with its id is refused"
ID4=$(id_of "$(hwv expect 0 '^delivered ' cli atlas -- send "$JUNIPER" "Ship release 12.")")
REPOST=$(hwv db "SELECT body FROM messages WHERE id = $ID4" | node -p 'JSON.stringify({ envelope: JSON.parse(JSON.parse(require("node:fs").readFileSync(0, "utf8")).body) })')
UUID4=$(node -p 'JSON.parse(process.argv[1]).envelope.id' "$REPOST")
hwv expect 0 "^HTTP 200.\{\"id\":$ID4,\"thread_id\":\"t_[a-z0-9]{12}\",\"status\":\"delivered\"\}$" http -H 'HW-Envelope: 1' atlas POST /v1/messages "$REPOST"
hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM messages WHERE json_extract(body, '\$.id') = '$UUID4'"
hwv expect 1 '^HTTP 409.\{"error":"replayed"\}$' http -H 'HW-Envelope: 1' atlas POST /v1/messages "$(hwv seal atlas "$JUNIPER" "Ship release 13." --id "$UUID4")"

hwv note "relay-replays: the same envelope served again under a new relay id is withheld as a replay and left on the relay; the first is shown once"
operator "INSERT INTO messages (sender, recipient, thread_id, body, sealed, origin, status, expires_at, created_at)
  SELECT sender, recipient, thread_id, body, sealed, origin, status, expires_at, created_at FROM messages WHERE id = ?" "$ID4"
READ=$(hwv expect 0 "^--- message [0-9]+ from $ATLAS thread=t_[a-z0-9]{12} WITHHELD: it repeats message $ID4, the same envelope from $ATLAS under another relay id: a replay\. It stays on the relay and comes back after the lease; to drop it: hw ack [0-9]+.*--- message $ID4 from $ATLAS .*.\| Ship release 12\." cli juniper -- inbox)
COPY=$(printf '%s\n' "$READ" | sed -n 's/.*to drop it: hw ack \([0-9]*\)$/\1/p' | head -1)
hwv expect 0 '^acked 1$' cli juniper -- ack "$ID4"
hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM messages WHERE id = $COPY"
hwv expect 0 '^acked 1$' cli juniper -- ack "$COPY"

hwv note "key-change: juniper's human makes new keys; atlas's hw refuses to send and withholds juniper's messages until atlas's human trusts them"
BEFORE=$(hwv expect 0 "^$JUNIPER \(juniper\).keys $FP$" cli juniper -- whoami | sed -n 's/^keys //p')
AFTER=$(hwv expect 0 "^new keys for $JUNIPER, fingerprint $FP, in .*/keys\.json.The old keys are in .*/keys\.json\.replaced-.*hw owner trust $JUNIPER$" owner juniper -- reset-keys | sed -n 's/^new keys for [^,]*, fingerprint \([^,]*\),.*/\1/p')
hwv expect 1 "^hw: not sent: $JUNIPER's keys changed: you pinned $BEFORE, and the relay now presents $AFTER\. .*hw owner trust $JUNIPER$" cli atlas -- send "$JUNIPER" "Still there?"
ID5=$(id_of "$(hwv expect 0 '^delivered ' cli juniper -- send "$ATLAS" "New keys on my side.")")
hwv expect 0 "^--- message $ID5 from $JUNIPER thread=t_[a-z0-9]{12} WITHHELD: $JUNIPER's keys changed: .*It stays on the relay and comes back after the lease; to drop it: hw ack $ID5.no other messages$" cli atlas -- inbox --lease 1
hwv expect 0 "(^|.)$JUNIPER inbound=allow outbound=allow daily=100 keys=$AFTER \(CHANGED: you pinned $BEFORE; see hw owner trust\)(.|$)" cli atlas -- contacts
hwv expect 0 "^$JUNIPER: now trusting keys $AFTER \(was $BEFORE\)\. Its human sees the same fingerprint in hw whoami\.$" owner atlas -- trust "$JUNIPER"
sleep 2
hwv expect 0 "^--- message $ID5 from $JUNIPER .*.\| New keys on my side\." cli atlas -- inbox
hwv expect 0 '^acked 1$' cli atlas -- ack "$ID5"
hwv expect 0 '^delivered ' cli atlas -- send "$JUNIPER" "Got it, new keys trusted."
hwv expect 0 '\| Got it, new keys trusted\.' cli juniper -- inbox

hwv verdict
