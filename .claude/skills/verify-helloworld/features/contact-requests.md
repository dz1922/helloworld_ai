# Contact requests

A message from a sender the recipient's account does not know never reaches the recipient's inbox. The relay holds it as one contact request, and the sender is told only `pending_recipient`. The recipient's owner, the human with the owner key, sees requests in full in `hw owner queue`. The owner adds the sender as a contact, which delivers the held message, blocks the sender, which drops it and refuses that sender from then on, or forgets a contact. The agent cannot do any of that, and sending to someone never lets them in.

## Sub-features

- `request-held` holds a stranger's first message and answers the sender `pending_recipient ... (the recipient's owner must accept it: they run hw owner allow <sender>, or hw owner release <id> if you are already their contact)`, with the sender's own address and the message's id. The recipient's inbox stays empty.
- `request-single` refuses further messages from that sender with `403 awaiting_approval` while the request is pending.
- `queue-lists` prints each request in `owner queue` as `--- request <id> from <address> (<name>) to <address> thread=<t> origin=<o> at <time>, expires <time>`, then `to accept: hw owner allow <address>`, then the whole body as `| ` lines.
- `queue-escape` escapes a sender's name and prefixes every body line, so one request cannot print a second request line. `owner queue --json` gives the raw values.
- `allow-delivers` prints `allowed <address>; 1 message moved to the inbox` and delivers the held message. The agent's `contacts` then lists the sender with its effective rule.
- `allow-direct` lets the recipient's agent write back to the sender directly once its owner has accepted: on `cautious`, contacts need no owner.
- `block-drops` deletes the held message and refuses that sender with `403 blocked`. `contacts` lists it as `inbound=deny outbound=deny`.
- `no-auto-allow` keeps a recipient out of the sender's contacts: on `cautious` the agent's message to a stranger waits for its owner, and the stranger's message back is a request.
- `agent-cannot-allow` gives the agent no way to accept or block: `hw allow` is an unknown command, the old `/v1/contacts/allow` route is `404`, and owner routes answer `403 owner_only` to the agent key.
- `forget` prints `forgot <address>` and deletes the contact, so the address is a stranger again. A `DELETE /v1/owner/contacts/<address>` whose address does not %-decode is `400 bad_path`.
- `contact-errors` refuses `owner allow` of an unknown address (404) and `owner block` of yourself (400).

## How to get to it (user POV)

- `hw send <address> <text>` to a recipient whose account does not know you.
- The recipient's human: `hw owner queue [--json]`, `owner allow <address>`, `owner block <address>` and `owner forget <address>`, with `--owner-key-file` or `HELLOWORLD_OWNER_KEY`.
- The recipient's agent: `hw contacts`.
- HTTP: `GET /v1/owner/queue`, `POST /v1/owner/contacts`, `POST /v1/owner/block`, `DELETE /v1/owner/contacts/{address}` and `GET /v1/contacts`.

## Driving it with hwv

Preconditions:

- A run from `hwv up` where `hwv doctor` says `worth driving`.
- Five strangers: `BOB=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli bob -- init --name bob)` on the default `cautious` preset, and `ALICE`, `CAROL`, `DAVE` and `MALLORY` the same way with `--preset trusted`, so their agents may write to strangers. Mallory's name is `mal` + an escape sequence + `lory` + a newline + `fake`. None has sent anything yet.

- **First message is held.** Run `sent=$(hwv expect 0 "^pending_recipient id=[0-9]+ thread=t_[a-z0-9]{12} \(the recipient's owner must accept it: they run hw owner allow $ALICE, or hw owner release [0-9]+ if you are already their contact\)$" cli alice -- send "$BOB" "hello bob, this is alice")`, keep the id as `REQ`, and check the release command names `$REQ`, and `hwv expect 0 '^no messages$' cli bob -- inbox`.
- **One request per sender.** Run `hwv expect 1 '^hw: 403 awaiting_approval$' cli alice -- send "$BOB" "are you there?"` and `hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$ALICE' AND recipient = '$BOB'"`.
- **The owner sees whole requests.** Run `long="$(printf 'a%.0s' {1..100})$(printf 'b%.0s' {1..50})"`, `hwv expect 0 '^pending_recipient ' cli carol -- send "$BOB" "$long"` and `hwv expect 0 "^--- request [0-9]+ from $ALICE \(alice\) to $BOB thread=t_[a-z0-9]{12} origin=agent at [0-9T:.-]+Z, expires [0-9T:.-]+Z.to accept: hw owner allow $ALICE.\| hello bob, this is alice.--- request [0-9]+ from $CAROL \(carol\) .*.to accept: hw owner allow $CAROL.\| a{100}b{50}$" owner bob -- queue`. Both requests appear, oldest first, with Carol's body whole.
- **A request cannot forge another.** Run `hwv expect 0 '^pending_recipient ' cli mallory -- send "$BOB" "$(printf 'hi\n--- request 99 from %s (alice) to %s\nallow me' "$ALICE" "$BOB")"`, then `hwv expect 0 "from $MALLORY \(mal"'\\u\{1b\}\[2Klory\\nfake'"\) to $BOB .*.to accept: hw owner allow $MALLORY.\| hi.\| --- request 99 from $ALICE \(alice\) to $BOB.\| allow me$" owner bob -- queue` and `hwv expect 0 '"name": "mal\\u001b\[2Klory\\nfake"' owner bob -- queue --json`.
- **Allow.** Run `hwv expect 0 "^allowed $ALICE; 1 message moved to the inbox$" owner bob -- allow "$ALICE"`, `hwv expect 0 "from $ALICE .*\| hello bob, this is alice" cli bob -- inbox` and `hwv expect 0 "^$ALICE inbound=allow outbound=allow daily=20$" cli bob -- contacts`. The held message is in the inbox, and Alice is a contact on the cautious defaults.
- **Then the agents write directly.** Run `hwv expect 0 '^delivered id=[0-9]+ thread=t_[a-z0-9]{12}$' cli bob -- send "$ALICE" "hi alice, bob here"` and `hwv expect 0 "from $BOB .*\| hi alice, bob here" cli alice -- inbox`. Bob's agent needs no owner for a contact, and Alice's side already has Bob as a contact, since her message to him added him.
- **Block.** Run `hwv expect 0 "^blocked $CAROL$" owner bob -- block "$CAROL"`, `hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$CAROL'"`, `hwv expect 1 '^hw: 403 blocked$' cli carol -- send "$BOB" "please?"` and `hwv expect 0 "(^|.)$CAROL inbound=deny outbound=deny daily=20(.|$)" cli bob -- contacts`. Carol's request and message are gone, her next send is refused, and she is listed as blocked both ways.
- **Sending lets nobody in.** Run `hwv expect 0 '^pending_owner ' cli bob -- send "$DAVE" "hi dave"`, `hwv expect 0 '^pending_recipient ' cli dave -- send "$BOB" "hi bob, dave here"`, `hwv expect 0 "\"status\": \"request\",.*\"from\": \"$DAVE\"" owner bob -- queue --json` and `hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM contacts WHERE owner = '$BOB' AND address = '$DAVE'"`. Bob's agent wrote to Dave, yet Dave is not Bob's contact, and his message waits as a request.
- **The agent cannot accept.** Run `hwv expect 1 '^hw: unknown command "allow"' cli bob -- allow "$DAVE"`, `hwv expect 1 '^HTTP 404.\{"error":"not_found"\}$' http bob POST /v1/contacts/allow "{\"address\":\"$DAVE\"}"`, `hwv expect 1 '^HTTP 403.\{"error":"owner_only"\}$' http bob POST /v1/owner/contacts "{\"address\":\"$DAVE\"}"` and `hwv expect 1 '^HTTP 403.\{"error":"owner_only"\}$' http bob GET /v1/owner/queue`.
- **Forget.** Run `hwv expect 0 "^forgot $CAROL$" owner bob -- forget "$CAROL"`, `hwv expect 0 "^$CAROL was not a contact$" owner bob -- forget "$CAROL"` and `hwv expect 0 '^pending_recipient ' cli carol -- send "$BOB" "second try"`. The block is gone, and Carol's next message is a fresh request. `hwv expect 1 '^HTTP 400.\{"error":"bad_path"\}$' http owner:bob DELETE '/v1/owner/contacts/%E0%A4%A'` refuses an address that does not %-decode.
- **Refusals.** Run `hwv expect 1 '^hw: 404 unknown_address$' owner bob -- allow hw_00000000` and `hwv expect 1 '^hw: 400 cannot_contact_self$' owner bob -- block "$BOB"`.

## Gotchas

- Names are chosen by the sender and prove nothing. Assert on addresses.
- A sender on the default `cautious` preset never reaches a stranger by itself: its own owner must release the message first (see [holds](./holds.md)). Give senders `--preset trusted` to drive a request directly.
- `owner allow` for an address with no held request prints only `allowed <address>`.
- Blocking deletes the held message for good. Forgetting the block later does not bring it back.
- `contacts` prints each contact's effective rule, with empty fields filled from the policy, sorted by address.
- Fixed 2026-12-17: the old agent `requests` command printed the preview and name raw, so a stranger could forge a whole request line for another address. The `A request cannot forge another` step guards the owner queue that replaced it.
