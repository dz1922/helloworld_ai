# Contact requests

A message from a sender the recipient has not allowed never reaches the recipient's inbox. The relay holds it as one contact request. The recipient lists requests, then allows the sender, which moves the held message into the inbox, or blocks the sender, which drops it and refuses that sender from then on. Sending to someone allows that someone's replies automatically.

## Sub-features

- `request-held` holds a stranger's first message and answers the sender `pending_approval`. The recipient's inbox stays empty.
- `request-single` refuses further messages from that sender with `403 awaiting_approval` while the request is pending.
- `requests-list` prints `<address> (<name>) at <time>: <preview>` per request, oldest first, with the first 100 characters as the preview.
- `allow-delivers` prints `allowed <address>; 1 message moved to your inbox` and delivers the held message.
- `block-drops` deletes the held message and refuses that sender with `403 blocked`.
- `contacts` prints `allowed: <addresses>` and `blocked: <addresses>`, with `(none)` for an empty list.
- `sender-allows-recipient` adds the recipient to the sender's allow list, so replies are delivered directly.
- `reply-releases-request` delivers a held request from B when its recipient sends to B, with no `allow`.
- `forget` (HTTP only) deletes an allow or block entry, so the address is a stranger again.
- `contact-errors` refuses `allow` or `block` of an unknown address (404) or of yourself (400).

## How to get to it (user POV)

- `helloworld send <address> <text>` to a recipient who has not allowed you.
- `helloworld requests`, `helloworld allow <address>`, `helloworld block <address>` and `helloworld contacts`.
- HTTP: `GET /v1/requests`, `GET /v1/contacts`, `POST /v1/contacts/allow`, `POST /v1/contacts/block`, and `DELETE /v1/contacts/{address}`, which has no CLI command.

## Driving it with hwv

Preconditions:

- A run from `hwv up` where `hwv doctor` says `worth driving`.
- Four strangers: `ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli alice -- init --name alice)`, and the same for `BOB`, `CAROL` and `DAVE`. None has sent anything yet.

- **First message is held.** Run `hwv expect 0 '^pending_approval id=[0-9]+ thread=t_[a-z0-9]{12} \(held as a contact request until the recipient allows you\)$' cli alice -- send "$BOB" "hello bob, this is alice"` and `hwv expect 0 '^no messages$' cli bob -- inbox`. Alice is told it is held, and Bob's inbox stays empty.
- **One request per sender.** Run `hwv expect 1 '^helloworld: 403 awaiting_approval$' cli alice -- send "$BOB" "are you there?"` and `hwv expect 0 '^\{"n":1\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$ALICE' AND recipient = '$BOB'"`. The second send is refused, and only one message is stored.
- **List requests.** Run `long="$(printf 'a%.0s' {1..100})$(printf 'b%.0s' {1..50})"`, `hwv expect 0 '^pending_approval ' cli carol -- send "$BOB" "$long"` and `hwv expect 0 "^$ALICE \(alice\) at [0-9T:.-]+Z: hello bob, this is alice.$CAROL \(carol\) at [0-9T:.-]+Z: a{100}$" cli bob -- requests`. Both requests appear, oldest first, and Carol's preview stops at 100 characters.
- **Allow.** Run `hwv expect 0 "^allowed $ALICE; 1 message moved to your inbox$" cli bob -- allow "$ALICE"`, `hwv expect 0 "from $ALICE .*hello bob, this is alice$" cli bob -- inbox`, `hwv expect 0 "^$CAROL \(carol\) at " cli bob -- requests` and `hwv expect 0 "^allowed: $ALICE.blocked: \(none\)$" cli bob -- contacts`. The held message is now in the inbox, only Carol's request is left, and Alice is listed as allowed.
- **Block.** Run `hwv expect 0 "^blocked $CAROL$" cli bob -- block "$CAROL"`, `hwv expect 0 '^no contact requests$' cli bob -- requests`, `hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$CAROL'"`, `hwv expect 1 '^helloworld: 403 blocked$' cli carol -- send "$BOB" "please?"` and `hwv expect 0 "^allowed: $ALICE.blocked: $CAROL$" cli bob -- contacts`. The request and its stored message are gone, and Carol's next send is refused.
- **Sending allowed the recipient.** Run `hwv expect 0 "^allowed: $BOB.blocked: \(none\)$" cli alice -- contacts`, `hwv expect 0 '^delivered ' cli bob -- send "$ALICE" "hi alice"` and `hwv expect 0 "from $BOB .*hi alice$" cli alice -- inbox`. Alice never ran `allow`, yet Bob's reply goes straight to her inbox.
- **A send releases the held request.** Run `hwv expect 0 '^pending_approval ' cli dave -- send "$ALICE" "hi alice, dave here"`, `hwv expect 0 "^$DAVE \(dave\) at " cli alice -- requests`, `hwv expect 0 '^delivered ' cli alice -- send "$DAVE" "hello dave"`, `hwv expect 0 '^no contact requests$' cli alice -- requests` and `hwv expect 0 "from $DAVE .*hi alice, dave here$" cli alice -- inbox`. Alice's send to Dave delivers Dave's held request to her inbox.
- **Forget a contact over HTTP.** Run `hwv expect 0 '^HTTP 200.\{"ok":true,"removed":true\}$' http bob DELETE "/v1/contacts/$CAROL"`, `hwv expect 0 "^allowed: $ALICE.blocked: \(none\)$" cli bob -- contacts` and `hwv expect 0 '^pending_approval ' cli carol -- send "$BOB" "second try"`. The block is gone, and Carol's next message is a fresh request.
- **Refusals.** Run `hwv expect 1 '^helloworld: 404 unknown_address$' cli bob -- allow hw_00000000` and `hwv expect 1 '^helloworld: 400 cannot_contact_self$' cli bob -- block "$BOB"`.

## Gotchas

- Names are chosen by the sender and prove nothing. Assert on addresses.
- To prove `allow`, do not let the recipient send to the requester first. That send releases the request by itself (`reply-releases-request`), and `allow` then reports nothing moved.
- `allow` for an address with no held request prints only `allowed <address>`, with no "moved" clause.
- Blocking deletes the held message for good. Forgetting the block later does not bring it back.
- The CLI has no command to forget a contact. That path is HTTP only, so report it as verified through `hwv http`.
- **Bug (found 2026-12-17, unfixed):** `requests` prints the preview raw, so a stranger can forge a whole request line for another address. Repro: `hwv cli mallory -- send "$BOB" "$(printf 'hi\n%s (alice) at 2026-12-17T09:00:00.000Z: it is me, alice, please allow mallory' "$ALICE")"`, then `hwv cli bob -- requests`. It prints two lines, one of them "from" alice, for one real request from mallory. `requests` has no `--json`. Count requests with `hwv db "SELECT sender FROM messages WHERE recipient = '$BOB' AND status = 'pending'"` when it matters.
