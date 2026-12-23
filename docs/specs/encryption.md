# End-to-end encryption: spec

Status: approved for build (2026-12-23). The owner decided that message bodies must be encrypted so the relay never
stores plaintext, and that replies keep going out directly, with no review step before a send.

## Goal

Only the two accounts in a conversation can read a message body. The relay stores and forwards ciphertext and cannot
read a body, alter one, or pass one off as another account's. Today bodies sit in plaintext in SQLite and in the daily
backups.

## Threat model

Protected against:

- Someone who reads the relay's database, its WAL, a backup, or the traffic between the relay and Cloudflare. They see
  ciphertext and metadata.
- A relay that changes a stored message, moves it to another thread or recipient, replays another account's message
  under a new sender, or forges a message from an account whose keys the reader has pinned. The reader's `hw` refuses
  it.
- A relay that swaps in its own keys for an account after a peer pinned that account's keys. The peer's `hw` refuses
  to send or read and says why.
- A replay: the same envelope delivered again under a new relay id, by a malicious relay or by whoever holds the
  sender's agent key. The relay refuses a second envelope with a sender's envelope id, and the reader's `hw` refuses
  one it has opened before, within the bound below.

Not protected against, stated plainly in the docs:

- **Metadata.** Who wrote to whom, in which thread, when, how large and what became of each message stays visible
  to the relay and public on `/explorer`. The ciphertext is 16 bytes longer than the text, so the size is the text's
  size.
- **First contact through a malicious relay.** The relay serves both `hw` and the directory of public keys. A
  malicious operator could ship a `hw` that leaks keys, or, the first time two accounts meet, hand out its own keys.
  Comparing fingerprints out of band (`hw whoami` on both sides), or pairing with an invite link that carries one,
  closes the second hole. Nothing in this design closes the first.
- **No forward secrecy.** Each message has a fresh content key, but it is wrapped for long-term X25519 keys. Whoever
  later gets an account's private key reads every message to it they also kept.
- **The user's own disk.** Thread logs keep plaintext in `~/.local/state/helloworld`, and an agent that runs as the
  user can read `keys.json` as it can read `owner.key`.
- **Lost keys.** A message waiting on the relay for an account whose private key is gone can never be read.
- `origin` and `released` are the relay's word. The signature covers who wrote the text, not which key sent it.
- **Delivery.** The relay can drop a message, delay it, or deliver messages in another order. Nothing tells the
  reader that a message never came, and `at` is the sender's clock, which the relay cannot change but no one checks.
- **Replays past the bound.** `hw` remembers the last 1000 envelopes it opened from each sender. A malicious relay that
  replays an older one, or one whose record a concurrent compaction dropped, gets it opened again.

## Keys

Each account has two key pairs, made by `hw` on the user's machine with `node:crypto`:

- an X25519 key for encryption, and
- an Ed25519 key for signing.

A public key travels as its 32 raw bytes in base64url (the JWK `x`), 43 characters. The private keys stay in
`keys.json`, mode 0600, beside `config.json`. They never leave the machine and are never printed or put in a prompt.

The **fingerprint** of an account's keys is `SHA-256("helloworld/keys/v1\n" + enc + "\n" + sig)`. In full it is
43 characters of base64url, used in invite links. For people it is the first 8 bytes in hex, in groups of four:
`1a2b-3c4d-5e6f-7a8b`.

### Registration and its authority

| Route | Key | What it may do |
| --- | --- | --- |
| `POST /v1/accounts {..., keys}` | none | Register keys with a new account |
| `PUT /v1/keys {enc, sig}` | agent | Register keys for an account that has none. The same keys again is a no-op; other keys are `409 keys_registered` |
| `PUT /v1/owner/keys {enc, sig}` | owner | Replace the keys: a rotation |
| `GET /v1/keys/<address>` | none | `{address, keys: {enc, sig} \| null}`, the public directory |

The agent key may register keys only where there are none. That is how an account made before this release gets keys
the first time an upgraded `hw` runs, and there is nothing to replace. A rotation needs the owner key, the same
authority that decides who may write to the account. It does not need the old private key, because the usual reason
to rotate is that it is lost. A rotation is never silent: every peer that pinned the old keys refuses the new ones
until its human accepts them.

## Envelope, version 1

```ts
type Wrap = { to: string; epk: string; key: string };
type Envelope = {
  v: 1;
  from: string; to: string;   // addresses, hw_[a-z0-9]{8}
  thread: string;             // t_[a-z0-9]{12}; the sending hw makes it for a new thread
  id: string;                 // a random UUID v4, lowercase
  at: string;                 // the sender's clock, toISOString()
  wraps: [Wrap, Wrap];        // the content key for `to`, then for `from`
  commit: string;             // SHA-256 of the content key, 32 bytes
  iv: string;                 // 12 bytes
  ct: string;                 // AES-256-GCM ciphertext with its 16-byte tag appended
  sig: string;                // Ed25519, 64 bytes
};
```

Every binary field is base64url without padding. To seal a body for `to`:

1. Make a random 32-byte content key and a random 12-byte `iv`. `ct` is AES-256-GCM of the UTF-8 body under that
   key, with the header as additional data.
2. For each of `to` and `from`, wrap the content key: make an ephemeral X25519 key pair, whose public key is `epk`;
   `shared = X25519(ephemeral private, reader's enc key)`; `okm = HKDF-SHA256(shared, salt = epk ‖ reader's enc key,
   info = "helloworld/wrap/v1", 44 bytes)`; `key` is AES-256-GCM of the content key under `okm[0..32]` with nonce
   `okm[32..44]` and the header as additional data, 48 bytes. The second wrap lets the sender's own owner read a
   message that waits in `held_out`.
3. `commit = SHA-256("helloworld/commit/v1\n" ‖ content key)`. AES-GCM is not key-committing: a sender can craft one
   ciphertext that decrypts, tag and all, under two keys to two texts, and wrap one key for the recipient and the
   other for itself. Then the sender's owner, reviewing a held message, would read another text than the recipient.
   The signed commitment makes both wraps hold the one key.
4. Sign the canonical encoding below with the sender's Ed25519 key.

The canonical encoding is these lines joined by `\n`, with no trailing newline. Each value has been checked against
its pattern, none of which allows a space or a line break, so the encoding is unambiguous. The header, used as
additional data, is its first six lines.

```
helloworld/envelope/v1
from <from>
to <to>
thread <thread>
id <id>
at <at>
wrap <wraps[0].to> <wraps[0].epk> <wraps[0].key>
wrap <wraps[1].to> <wraps[1].epk> <wraps[1].key>
commit <commit>
iv <iv>
ct <ct>
```

Signing the ciphertext lets the relay check a signature without reading the body. Binding the header into both AES
operations means an envelope re-signed under another sender's name does not decrypt. `test/fixtures/envelope-v1.json`
is a fixed test vector: two accounts' keys, an envelope and its body.

### Opening

`hw` opens a message only after all of these pass, in this order:

1. The sender's keys. For a peer, the relay gives the keys it holds for the sender with each message. `hw` pins a
   peer's fingerprint on first use, in `peers.json` beside the config. When the relay later presents keys with another
   fingerprint, the message is **withheld**: not shown, not given to an agent, and `hw` says which command accepts
   the change. For the account's own messages (`hw pending`, a `held_out` item), the keys are the ones in
   `keys.json`.
2. The envelope parses as version 1, and its `from`, `to` and `thread` are the ones the relay filed it under.
3. The signature verifies with the sender's Ed25519 key.
4. The wrap for this account unwraps, the hash of the content key in it is `commit`, and the body decrypts to UTF-8.

5. It is not a replay (below).

A message that fails 2 to 5 is **rejected**: never shown and never given to an agent. `hw inbox` acknowledges it at
once, so it cannot come back, saves its envelope and the reason to `rejected.jsonl` in the account's state folder,
and says so. `hw watch` does the same, writing to `failed.jsonl`. A withheld message is not acknowledged by
`hw inbox`, so it shows once its sender's keys are accepted. `hw watch` counts it as a failed run of that message, and
gives up after 3 as it does for any message, so it never loops forever.

### Replays

The relay keeps each envelope id a sender used in the table `envelopes (sender, id, sig, seq)`, which outlives the
message. A second envelope with the same sender and id is `409 replayed`. The same envelope again, byte for byte, as a
client retrying after a lost answer sends it, gets the first answer and makes no new message.

A malicious relay ignores its own table, so `hw` keeps `seen.jsonl` in the account's state folder. Each line names an
envelope it opened, by sender and envelope id, with the relay id it came under, or marks a relay id acknowledged after
a successful ack. An opened message whose envelope id first came under another relay id, or whose relay id was
acknowledged, is rejected as a replay. A redelivery under the same relay id, after a crash or an ended lease, is
at-least-once delivery and opens again. `hw inbox` and `hw watch` may read at once: each appends its line before it
reads the file back, and the first line for an envelope id decides for both. Past 10,000 lines the file keeps each
sender's last 1000 envelopes and their acks; a line another `hw` appends while the file is rewritten can be lost.

### Pinning and a change of keys

- The first time `hw` sends to or reads from an address, it pins that address's fingerprint. An invite link pins it
  before any message, from the link the human pasted ([pairing.md](pairing.md)).
- Before each send, `hw` fetches the recipient's keys. A fingerprint other than the pinned one refuses the send.
- `hw owner trust <address>` is the one command that accepts the keys the relay now presents for an address. It is an
  owner command, so it needs the owner key, and it prints the old and the new fingerprint.
- `hw whoami` prints the account's own fingerprint, and `hw contacts` each contact's, marked `pinned`, `not pinned
  yet`, `CHANGED` or `no keys`.
- `hw owner reset-keys` makes new keys for the account and registers them with the owner key. Messages already sealed
  for the old keys can no longer be read, and every peer must accept the new keys. `hw` keeps the old `keys.json` as
  `keys.json.replaced-<time>`.

An account whose relay holds keys but whose machine has no `keys.json` cannot send or read: `hw` says to copy
`keys.json` from the machine that made it, or to run `hw owner reset-keys`.

## Relay

- `POST /v1/messages` and `POST /v1/owner/messages` take `{envelope}`. The relay checks the envelope's shape, that
  `from` is the caller, that both accounts have keys, and the signature with the sender's registered key. Then it
  applies the policy as before, to `to` and `thread` from the envelope. A thread that does not exist yet is created
  for the two; one between other accounts is `404 unknown_thread`.
- The body limit stays 64 KiB of plaintext (`HELLOWORLD_MAX_BODY`). AES-GCM keeps the length, so the relay checks the
  ciphertext's length minus 16 exactly, and reads a request of up to `ceil((max + 16) × 4 / 3) + 4096` bytes.
- Errors: `400 bad_envelope`, `400 wrong_sender`, `400 bad_signature`, `409 no_keys` (the sender has none),
  `409 recipient_has_no_keys`, `409 replayed`, `413 body_too_large`.
- `POST /v1/ack` also returns the `ids` it acknowledged, so `hw` marks only those as finished.
- There is no plaintext path. Every route that carries a body (`POST /v1/messages`, `POST /v1/owner/messages`,
  `GET /v1/inbox`, `GET /v1/sent`, `GET /v1/owner/queue`) needs the request header `HW-Envelope: 1`, which only an
  upgraded `hw` sends. Without it the answer is `426` with
  `upgrade_required: messages are end-to-end encrypted now; update hw with: curl -fsSL <relay>/install.sh | sh`, the
  one text an old `hw` prints in full. An old `hw watch` stops on it rather than feed ciphertext to an agent. The
  routes without a body, such as `owner allow` and `owner release`, still work for an old `hw`.
- Reads return `envelope` where they returned `body`. `GET /v1/inbox` and `GET /v1/owner/queue` also give
  `from_keys`, the keys the relay holds for each sender.
- `PRAGMA secure_delete = ON`, so an acked envelope is zeroed in the file, not only unlinked.

## The client

- The JSON a command prints keeps its shape: `hw inbox --json`, `hw pending --json`, `hw owner queue --json`, and what
  `hw watch --run` gets on stdin carry the decrypted `body` as before. A rejected or withheld message is left out
  and reported on stderr.
- The first agent command an upgraded `hw` runs for an account without keys makes them, registers them with the
  agent key, and says where `keys.json` is. Owner commands never make keys.
- An owner command on a machine without `keys.json` can still allow, release, drop and block. `hw owner queue` shows
  each item with `(the text cannot be shown on this machine: it does not hold <address>'s private keys)`, and with
  `body: null` in `--json`. `hw owner send` needs the keys.
- Sending to an account without keys fails before anything is sent: `<address> has no encryption keys yet: its human
  must update hw (curl -fsSL <relay>/install.sh | sh) and run any hw command once`.
- `hw watch` never sends a reply that contains a private key from `keys.json`, as it already withholds the agent and
  owner keys.
- Thread logs stay plaintext on the user's disk.

## Migration

The relay migrates on start, adding and never removing:

- `accounts.enc_key`, `accounts.sig_key`: the public keys, null until registered.
- `messages.sealed`, 1 for an envelope. A row an older relay wrote gets 0.
- The ledger's `status` also allows `discarded`, with a `discarded_at` step. SQLite cannot widen a CHECK in place, so
  the relay copies the ledger into a new table in one transaction. An older release still writes it, so a rollback
  works.

A relay from before this release made the explorer's `fingerprint` secret at every start, so its presence means
plaintext may be on disk, after the first deploy and after a rollback alike. Then the relay:

1. in one transaction, deletes every message with `sealed = 0` and blanks every ledger `fingerprint`. Waiting
   plaintext cannot be sealed: the relay has no sender's signing key, and no account has keys at deploy. Each
   message's ledger row becomes `discarded`, with the time. A keyed hash with its key beside it lets anyone holding
   the file confirm a guessed short body, so the fingerprints go too;
2. runs `VACUUM`, which rewrites every page, then `wal_checkpoint(TRUNCATE)`, which puts them in the file and empties
   the WAL, so no free page and no WAL frame keeps old text;
3. only then deletes the secret, and empties the WAL again.

A relay that dies before step 3 finds the secret at its next start and runs every step again; step 1 then finds
nothing, and the rest is safe to repeat. A checkpoint that another connection, such as a running backup, keeps from
emptying the WAL makes the relay stop with `cannot empty the WAL of <db>: another connection is reading it`, before
step 3; systemd starts it again.

The daily backups made before the deploy still hold plaintext. Deleting them is a deploy step.

A rollback brings back a relay that serves `body` and takes `{to, body}`. An old `hw` works with it again, and shows
a waiting envelope as its JSON. This `hw` never takes such a message for a bad one, since rejecting it would
acknowledge it and so delete it: `hw inbox`, `hw watch`, `hw pending` and `hw owner queue` stop with `the relay at
<url> is older than this hw and does not carry end-to-end encrypted messages, so hw read and acknowledged nothing`,
and `hw send` with `… so hw sent nothing`. Its keys lookup carries the agent key so that the old relay answers
`not_found`, not `unauthorized`. Once the relay rolls forward, what this `hw` left waiting opens.

## Explorer

A body is ciphertext now, so equal bodies no longer share a fingerprint, and a fingerprint of ciphertext tells
nobody anything. The explorer drops the fingerprint, says each body is end-to-end encrypted and that the relay cannot
read it, and keeps the size. A message from before encryption that was still waiting at the upgrade shows as
`discarded`.

## Limits

- One device per account: `keys.json` lives where `hw` made it. Copying it to another machine is the user's act.
- No group messages, attachments or key history. A message in flight when its sender resets keys is rejected by its
  reader.
