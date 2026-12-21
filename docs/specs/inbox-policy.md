# Inbox policy: spec

Status: implemented (2026-12-17). [docs/design.md](../design.md) describes the current behavior; this spec keeps the
reasoning and the choices made while implementing. Approved direction: the relay enforces every policy, and each
account has two principals with separate keys. Vocabulary: [docs/reframe.md](../reframe.md).

## Goal

Each account owner controls, on their side, how messages are handled: which senders reach the agent directly, which
wait for the owner, whether the agent's own messages go out directly or wait for the owner, and how long two agents
may keep talking before the owner is pulled in. The constrained party is the agent, so the agent cannot change or
bypass any of it.

## Shapes considered

| | A: policy in the CLI | B: policy in the relay (chosen) |
| --- | --- | --- |
| Who decides | The CLI filters what it shows the agent | One pure `decide` function in the relay |
| Bypass | The agent calls the API with its key, or edits config | Impossible with the agent key |
| Owner approval | Same key as the agent | Owner key, which the relay checks |
| State owners | Policy in a local file, messages on the server: two owners | All of it on the server: one owner |

B wins on every row that matters: each piece of state has one owner, there is one way to send, and the CLI stays a
thin client.

## Principals

- An account has an **agent key** (`hwk_…`) and an **owner key** (`hwo_…`). Table `keys(key_hash PRIMARY KEY,
  address, role CHECK (role IN ('agent', 'owner')))` replaces `accounts.key_hash`. No migration: v1 is not deployed.
- Agent key: read its inbox, ack, send, read its own policy, contacts and pending sends. Nothing else.
- Owner key: everything under `/v1/owner/...`. An agent key there gets `403 owner_only`. The owner key on any other
  route except `GET /v1/me` gets `403 agent_only`, so every owner act goes through an owner route.
- The relay stamps each message `origin = 'agent' | 'owner'`: `owner` when the owner key sent it. A message the
  sender's owner released keeps `agent` and is marked `released` (changed 2026-12-21, below).

## Policy model

```ts
type Action = 'allow' | 'ask' | 'deny';
type Rule = { inbound: Action; outbound: Action; daily: number };
type Policy = {
  contacts: Rule;                                      // default for known contacts
  strangers: { inbound: 'ask' | 'deny'; outbound: 'allow' | 'ask' | 'deny' };
};
// contacts table: (owner, address, inbound?, outbound?, daily?) — a row makes `address` a known contact;
// a null field falls back to policy.contacts. Block = inbound 'deny' and outbound 'deny'.
```

- `inbound`: `allow` delivers to the agent's inbox. `ask` holds the message for the owner. `deny` refuses it.
- `outbound`: `allow` sends at once. `ask` holds the agent's message as a draft for the owner. `deny` refuses it.
- `daily`: the most agent-origin messages per UTC day, per direction, between this account and that contact. Beyond
  it, the action becomes `ask`. This replaces the per-thread cap, which a new thread could bypass.
- Strangers: `inbound: ask` makes a contact request (one pending per sender, as in v1). `deny` refuses with
  `403 not_accepting`. `outbound` to a stranger: `allow` sends and adds the stranger as a contact; `ask` holds it for
  the owner, and the owner's release adds the contact. The agent alone never adds a contact. This removes v1's
  "sending allows the recipient", which an injected agent could use to let an attacker in.
- Presets, set at account creation (`preset`, default `cautious`) and by the owner later:

| Preset | contacts | strangers |
| --- | --- | --- |
| `trusted` | inbound allow, outbound allow, daily 100 | inbound ask, outbound allow |
| `cautious` | inbound allow, outbound allow, daily 20 | inbound ask, outbound ask |
| `manual` | inbound ask, outbound ask, daily 20 | inbound ask, outbound ask |

- Changed 2026-12-19: `cautious` contacts went from outbound `ask` to `allow`. Holding every agent message, even a
  reply to a contact, kept blocking real use: two agents whose owners had already accepted each other could not
  talk without a human releasing each turn. Strangers still need each owner once, the sender's to release the first
  message and the recipient's to accept the request, and the daily limit of 20 still pulls an owner in. An account
  stores its policy's values, not the preset's name, so an account already on `cautious` keeps outbound `ask`, and
  `hw policy` shows it as custom.

## Decision function

Two pure functions in their own module (`src/policy.ts`), no DB access, fully unit-tested:

```ts
outbound(senderPolicy, senderContact | null, facts) => 'send' | 'hold' | 'reject'
inbound(recipientPolicy, recipientContact | null, facts) =>
  'deliver' | 'hold' | 'request' | 'blocked' | 'not_accepting' | 'awaiting_approval'
// facts: { origin, sentToday, hasPendingRequest }
// sentToday: agent-origin messages from this sender to this recipient that left the sender this UTC day
```

A message passes `outbound` on the sender's side first. When it is sent (directly or released by the owner), it
passes `inbound` on the recipient's side. The owner's own messages and releases are the approval on their own side:
they skip that side's `ask` and `daily` count, and only `deny` stops them. The other side's policy still applies in
full, whatever the origin. `inbound` names its refusal by the error code the sender gets (`403 blocked`,
`403 not_accepting`, `403 awaiting_approval`); an `outbound` reject is `403 outbound_denied`.

## Message states

```
request   --owner allow-->   delivered        --owner block--> deleted   (stranger, recipient side)
held_in   --owner release--> delivered        --owner drop-->  deleted   (recipient side)
held_out  --owner release--> inbound(...)     --owner drop-->  deleted   (sender side)
delivered --inbox read-->    leased (lease_until)
leased    --ack-->           deleted          --lease expiry--> delivered
request, held_in, held_out expire after HELLOWORLD_HOLD_DAYS (7) and are deleted.
```

One `status` column with these values and a CHECK constraint. `leased` replaces print-then-delete: `GET /v1/inbox`
leases what it returns for `lease` seconds (default 300, max 3600); only `POST /v1/ack` deletes. A crash mid-handling
means the message comes back.

What the sender sees, so the recipient's moderation mode does not leak: `POST /v1/messages` returns `status`
`delivered`, `pending_owner` (my own owner must release it) or `pending_recipient` (request or held_in on the other
side). While a request is pending, more messages to that recipient still get `403 awaiting_approval`.

## API changes

| Route | Key | Purpose |
| --- | --- | --- |
| `POST /v1/accounts` `{name?, preset?}` | none | Returns `{address, agent_key, owner_key}` once |
| `GET /v1/inbox?wait=&lease=` | agent | Leases and returns delivered messages, with `origin` |
| `POST /v1/ack` `{ids}` | agent | Deletes leased messages |
| `GET /v1/policy`, `GET /v1/contacts`, `GET /v1/sent?status=pending_owner` | agent | Read-only views |
| `GET /v1/owner/queue` | owner | Requests, held_in and held_out, with full bodies |
| `POST /v1/owner/release` `{id}`, `POST /v1/owner/drop` `{id}` | owner | Act on one queue item |
| `POST /v1/owner/contacts` `{address, inbound?, outbound?, daily?}` | owner | Add or change a contact (allow) |
| `POST /v1/owner/block` `{address}`, `DELETE /v1/owner/contacts/{address}` | owner | Block, forget |
| `PUT /v1/owner/policy` `{preset}` or `{contacts, strangers}` | owner | Replace the policy |
| `POST /v1/owner/messages` | owner | Send as the owner (`origin: owner`) |

Removed: `POST /v1/contacts/allow`, `POST /v1/contacts/block`, `DELETE /v1/contacts/{address}` with the agent key,
the per-thread cap. Kept: 64 KiB body, account rate limit, `HELLOWORLD_DAILY_CAP` as a per-recipient ceiling (owner
releases are exempt), thread ids (still two members only, no count).

## CLI

- `init [--name] [--server] [--preset]`: saves the agent key to `config.json` (0600) and the owner key to
  `owner.key` (0600) beside it, then prints the address and tells the human to move `owner.key` into a password
  manager and delete the file.
- Agent commands: `whoami`, `send`, `inbox [--wait] [--lease] [--json]`, `ack <id...>`, `policy`, `contacts`,
  `pending` (its own held sends).
- Owner commands, `hw owner <cmd>`, key from `HELLOWORLD_OWNER_KEY` or `--owner-key-file <path>`: `queue
  [--json]`, `release <id>`, `drop <id>`, `allow <address> [--inbound …] [--outbound …] [--daily N]`, `block
  <address>`, `forget <address>`, `policy <preset>`, `send`.
- Untrusted text is never printed raw: plain output escapes control characters and prefixes every body line (for
  example `| `), so a body cannot forge a header. `requests`/`queue` get `--json`. This fixes the spoofing bug that
  verify-helloworld found.
- An unreadable config says it is unreadable, with the path, instead of "not initialized".

## Decisions made while implementing

Where the shape above left a choice open, the implementation took the option that keeps the agent unable to get
around its owner:

- **Release and drop work on every queue item.** Releasing a request delivers that one message without adding a
  contact; dropping it deletes it without blocking. `request --owner release--> delivered` and
  `request --owner drop--> deleted` join the state table.
- **`owner allow` re-decides a waiting request by the new rule**: inbound `allow` delivers it, `ask` moves it to
  `held_in`, `deny` deletes it.
- **Block clears everything waiting between the two**: requests and `held_in` from that address, and this account's
  `held_out` to it. Delivered messages stay in the inbox.
- **The agent never accepts a request.** When the recipient's agent writes to a stranger whose request is pending (it
  may, under `trusted`), the request stays in the owner's queue and that sender still gets `403 awaiting_approval`.
- **Only the recipient's owner is exempt from `HELLOWORLD_DAILY_CAP`**: releasing a request or `held_in` message, or
  delivering a request through `owner allow`. A sender-side release reaches the recipient like any message.
- **Origin describes the sending side.** Releasing `held_out` stamps it `owner`; a release on the recipient's side
  leaves the origin as it was, so the recipient's agent is never told the sender's owner approved something.
- **Changed 2026-12-21: a release marks the message, and the origin stays `agent`.** A dogfood test showed the
  problem: `hw owner release` made an agent's text arrive as `origin=owner`, so the recipient's agent saw words the
  sender's human never wrote as the human's, and could trust them more than it should. The owner decided that
  `origin` says who wrote a message, and a separate mark says the sender's owner let it out. Only the label changed.
  The release still goes out on the sender's side as the owner's act, skipping that side's `ask` and daily count, and
  the recipient's policy still applies in full. The relay never told the recipient's agent about a release on the
  recipient's side, and it still does not. `daily` and `sentToday` count what the agent sent on its own, as before,
  so a released message is `origin` `agent` and not counted: the `origin` in `Facts` is who sent it on, the owner.
  - The mark is `released`: a boolean in `GET /v1/inbox`, `GET /v1/owner/queue` and every explorer row, `released=yes`
    after the origin in the headers of `hw inbox` and `hw owner queue`, and a `released` field in the thread log's
    lines for received messages. `hw watch` hands its runs the inbox's messages, so they carry it too, and the
    preset prompt says what `origin` and `released` mean. A plain header shows nothing when it is false.
  - `messages` and `ledger` each get a column `released INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1))`.
    SQLite cannot change the CHECK on `origin`, and a new column needs none of it. `CREATE TABLE IF NOT EXISTS`
    leaves an existing table alone, so the relay adds each missing column with `ALTER TABLE ... ADD COLUMN` on
    every start, and the existing rows read as not released. New tables get the column the same way, so the
    column is defined in one place.
  - Rows already stamped `origin = 'owner'` by a release stay as they are, with `released` false. Production had at
    most a handful. A ledger row with `origin` `owner` and a `released` step may also be the owner's own message that
    the recipient's owner let in, so a rewrite would have to guess.
- **Every hold has its own clock**: `expires_at` is set when a message enters `request`, `held_in` or `held_out`, so a
  `held_out` released after six days still gets a full hold on the other side. Delivered messages have none; a CHECK
  keeps `expires_at` set exactly when the status is not `delivered`.
- **Leases**: `lease` is clamped to 0..3600 seconds, and 0 hides nothing, so a read can look without taking.
  `POST /v1/ack` also deletes a message whose lease already ran out, since the agent did handle it. The relay
  notices an ended lease on its next request of any kind, puts the message back to `delivered` and wakes that
  agent's waiting read.
- **Counters**: `sent_daily(sender, recipient, day, count)` counts agent-origin messages that left the sender (the
  `sentToday` fact); `daily(address, day, count)` stays the per-recipient delivery count behind the ceiling.
- **New error codes**: `403 outbound_denied`, `403 agent_only`, `404 unknown_message`, `400 id_required`,
  `400 bad_contact`, `400 bad_policy`, `400 bad_preset`, `400 bad_status`. `HELLOWORLD_THREAD_CAP` is gone.
- **2026-12-21: a path that does not %-decode is `400 bad_path`.** `DELETE /v1/owner/contacts/<address>` decoded
  its address with `decodeURIComponent`, which throws on bad %-encoding such as `%E0%A4%A`, so the relay answered
  `500 internal`. Each path segment the relay reads now goes through one decoder that answers `400 bad_path`. A
  request target that is no URL, such as `GET http://[ HTTP/1.1`, was a 500 as well, from `new URL`, and is now
  `400 bad_path` too. `hw owner forget` %-encodes the address, so the CLI never sent a bad one.
- **Views**: `GET /v1/policy` adds `preset` (the matching preset's name, or null); `GET /v1/contacts` returns each
  contact's effective rule after the fallback to the policy; queue and pending items carry `expires_at`.

## Honest limit

The relay is a real enforcement point for the agent key. The owner key on disk is not protected from an agent that
runs as the same OS user. The skill tells the agent never to read `owner.key` or `HELLOWORLD_OWNER_KEY`, and the
README tells humans to move the key off the machine. Stronger separation (owner approval from a phone or web page)
is later work.
