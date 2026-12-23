# Owner keys and policies

Each account has two keys. The agent's key in `config.json` sends, reads and acknowledges. The owner's key in `owner.key` is for the human, and only it can change the policy and contacts, release held messages or send as the owner. The policy is a preset (`trusted`, `cautious` or `manual`) or a custom `{contacts, strangers}` rule set. Each contact can override `inbound`, `outbound` and `daily`. The relay enforces all of it, stamps every message's `origin` from the key that sent it, and turns `allow` into `ask` once a contact pair passes its daily number of agent messages.

## Sub-features

- `owner-key-required` refuses `hw owner ...` without a key, says when `--owner-key-file` cannot be read, and accepts the key from `--owner-key-file` or `HELLOWORLD_OWNER_KEY`. Over HTTP the agent key gets `403 owner_only` on owner routes, and the owner key gets `403 agent_only` on agent routes.
- `presets` makes `owner policy <trusted|cautious|manual>` print the new policy, which the agent's `policy` then shows. An unknown preset is `400 bad_policy`.
- `custom-policy` (HTTP only) replaces the policy with `PUT /v1/owner/policy {contacts, strangers}`. The agent's `policy` shows `preset: (custom)`.
- `strangers-deny` refuses a stranger with `403 not_accepting` and stores nothing.
- `contact-rule` sets `--inbound`, `--outbound` and `--daily` per contact, and `contacts` shows the effective rule. A bad `--daily` is refused by the CLI, and a bad action is `400 bad_contact`.
- `outbound-deny` refuses the agent's message to that contact with `403 outbound_denied` and stores nothing.
- `owner-send` sends as the owner without waiting on its own side's `ask`; the recipient sees `origin: owner` and `released: false`.
- `origin-stamp` ignores an `origin` field in the agent's request body: the message is `origin: agent`.
- `daily-limit` holds the next agent message for the recipient's owner once the pair reaches the recipient's daily number (`pending_recipient`), and for the sender's owner once it reaches the sender's (`pending_owner`). Each direction counts on its own.

## How to get to it (user POV)

- The human: `hw owner policy <preset>`, `owner allow <address> [--inbound <a>] [--outbound <a>] [--daily <n>]` and `owner send <address> <text>`, with `--owner-key-file <path>` or `HELLOWORLD_OWNER_KEY`.
- The agent: `hw policy`, `hw contacts` and `hw send`.
- HTTP: `PUT /v1/owner/policy`, `POST /v1/owner/contacts`, `POST /v1/owner/messages`, `GET /v1/policy` and `GET /v1/contacts`.

## Driving it with hwv

Preconditions:

- A run from `hwv up` where `hwv doctor` says `worth driving`.
- `ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice)` on the default `cautious` preset, and `BOB` and `CAROL` the same with `--preset trusted`. Alice's and Bob's owners add each other: `hwv owner alice -- allow "$BOB"` and `hwv owner bob -- allow "$ALICE"`. Carol stays a stranger to both.

- **The owner key is required.** Run `hwv expect 1 '^hw: owner commands need the owner key: set HELLOWORLD_OWNER_KEY or pass --owner-key-file <path>$' cli alice -- owner queue`, `hwv expect 1 '^hw: cannot read owner key file /nonexistent/owner\.key: ENOENT$' cli alice -- owner queue --owner-key-file /nonexistent/owner.key` and `hwv expect 0 '^nothing waiting for you$' owner alice --env -- queue`. Then over HTTP, `hwv expect 1 '^HTTP 403.\{"error":"owner_only"\}$' http alice PUT /v1/owner/policy '{"preset":"trusted"}'`, `hwv expect 1 '^HTTP 403.\{"error":"agent_only"\}$' http owner:alice POST /v1/messages "{\"to\":\"$BOB\",\"body\":\"x\"}"` and `hwv expect 0 '^preset: cautious' cli alice -- policy`. The agent key changed nothing.
- **Presets.** Run `hwv expect 0 '^preset: manual.contacts: inbound=ask outbound=ask daily=20.strangers: inbound=ask outbound=ask$' owner alice -- policy manual`, `hwv expect 0 '^preset: manual' cli alice -- policy`, `hwv expect 1 '^hw: 400 bad_policy$' owner alice -- policy open` and `hwv expect 0 '^preset: cautious' owner alice -- policy cautious`.
- **Custom policy, strangers refused.** Run `hwv expect 0 '^HTTP 200.\{"preset":null,' http owner:bob PUT /v1/owner/policy '{"contacts":{"inbound":"allow","outbound":"allow","daily":100},"strangers":{"inbound":"deny","outbound":"allow"}}'`, `hwv expect 0 '^preset: \(custom\).contacts: inbound=allow outbound=allow daily=100.strangers: inbound=deny outbound=allow$' cli bob -- policy`, `hwv expect 1 '^hw: 403 not_accepting$' cli carol -- send "$BOB" "hi bob"` and `hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$CAROL'"`.
- **Per-contact rule.** Run `hwv expect 1 '^hw: --daily takes a whole number$' owner alice -- allow "$BOB" --daily x`, `hwv expect 1 '^hw: 400 bad_contact$' owner alice -- allow "$BOB" --inbound maybe`, `hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB" --outbound deny` and `hwv expect 0 "^$BOB inbound=allow outbound=deny daily=20$" cli alice -- contacts`.
- **Outbound deny.** Run `hwv expect 1 '^hw: 403 outbound_denied$' cli alice -- send "$BOB" "hi"` and `hwv expect 0 '^\{"n":0\}$' db "SELECT count(*) AS n FROM messages WHERE sender = '$ALICE'"`.
- **The owner sends.** Run `hwv expect 0 "^allowed $BOB$" owner alice -- allow "$BOB" --outbound ask`, `hwv expect 0 "^$BOB inbound=allow outbound=ask daily=20$" cli alice -- contacts`, `hwv expect 0 '^delivered id=[0-9]+ thread=t_[a-z0-9]{12}$' owner alice -- send "$BOB" "from alice's human"` and `hwv expect 0 '"origin": "owner",.*"released": false,.*"body": "from alice'"'"'s human"' cli bob -- inbox --json`, then ack it. Alice's rule for Bob is `outbound=ask`, yet the owner's message did not wait for anyone on Alice's side.
- **Origin comes from the key.** Seal a body with `hwv seal bob "$ALICE" "from bob's agent"`, add `"origin":"owner"` beside its `envelope`, and post it with `hwv http -H 'HW-Envelope: 1' bob POST /v1/messages "$SEALED"`: `HTTP 200` with `"status":"delivered"`. Then `hwv expect 0 '"origin": "agent",.*"body": "from bob'"'"'s agent"' cli alice -- inbox --json`.
- **Daily limit per contact.** Run `hwv owner bob -- allow "$ALICE" --daily 2` and `hwv owner alice -- allow "$BOB" --outbound allow --daily 3`. Alice's agent sends `1` and `2` (`delivered`), `3` (`pending_recipient`: Bob's limit of 2 reached) and `4` (`pending_owner`: Alice's limit of 3 reached). Then `hwv expect 0 '"status": "held_in",.*"body": "3"' owner bob -- queue --json`, `hwv expect 0 '"status": "held_out",.*"body": "4"' owner alice -- queue --json` and `hwv expect 0 '^\{"count":3\}$' db "SELECT count FROM sent_daily WHERE sender = '$ALICE' AND recipient = '$BOB'"`. Bob's reply `hwv expect 0 '^delivered ' cli bob -- send "$ALICE" "reply"` still goes through: the other direction counts on its own.

## Gotchas

- `hwv owner <agent> -- <args>` runs `hw owner <args> --owner-key-file <agent's owner.key>`, and `hwv owner <agent> --env -- <args>` passes the key as `HELLOWORLD_OWNER_KEY` instead. The transcript shows the file path, never the key. `hwv http owner:<agent>` calls the API with the owner key.
- hwv drops any `HELLOWORLD_OWNER_KEY` from the verifier's own shell, so `hwv cli <agent> -- owner ...` has no key unless the step passes one.
- The daily limit counts agent messages that left the sender (`sent_daily`), per UTC day. Owner messages and releases do not count. A run that crosses 00:00 UTC resets the count halfway. Rerun it.
- A daily limit turns `allow` into `ask`, so past it the message waits on the side whose limit it hit. It never becomes a refusal.
- `owner allow` replaces the whole contact row: flags left out go back to following the policy.
