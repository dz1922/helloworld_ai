# End-to-end encryption

`hw` makes an X25519 and an Ed25519 key pair for each account, keeps the private halves in `keys.json` beside the config, and registers the public halves with the relay. Each body goes out as a signed envelope sealed for the recipient and the sender. The relay checks the signature, stores the envelope, and can read none of it. The reader's `hw` checks the sender's keys against the ones it pinned, the signature, the addresses and thread, and the replay memory, and only then shows the text or gives it to an agent. The spec is [docs/specs/encryption.md](../../../../docs/specs/encryption.md).

## Sub-features

- `sealed-at-rest`: while messages wait, the database holds only version 1 envelopes, and neither `relay.db`, its `-wal` and `-shm`, a backup made by `deploy/backup.ts`, nor the relay's log holds any text.
- `reader-opens`: the recipient reads the text, and `hw contacts` then shows the sender's fingerprint as `(pinned)`.
- `owner-without-keys`: on a machine with the owner key and no `keys.json`, `hw owner queue` shows `(the text cannot be shown on this machine: it does not hold <address>'s private keys)` and `"body": null` in `--json`, and `hw owner allow` still lets the request in.
- `old-client`: a body route without `HW-Envelope: 1` is `426` with `upgrade_required: … update hw with: curl -fsSL <relay>/install.sh | sh`, and a plaintext `{to, body}` is `400 bad_envelope`.
- `key-authority`: the agent key cannot replace registered keys (`409 keys_registered`) or use the owner route (`403 owner_only`).
- `relay-tampers`: a ciphertext the operator changed in the database is `REJECTED`, never shown, acked, and kept in `rejected.jsonl`.
- `sender-retries`: the same envelope posted again gets the first answer and is stored once; another envelope with its id is `409 replayed`.
- `relay-replays`: the same envelope served under a second relay id is `WITHHELD` as a replay and left on the relay, the first is shown once, and `hw ack` drops the copy.
- `key-change`: after `hw owner reset-keys` on one side, the other side's `hw send` says `not sent: <address>'s keys changed: you pinned X, and the relay now presents Y …`, its inbox shows the peer's message as `WITHHELD`, `hw contacts` says `CHANGED`, and `hw owner trust <address>` accepts the new keys, after which the withheld message opens and sends work again.

## How to get to it (user POV)

- `hw init` makes `keys.json`. An account made before encryption gets it on its first agent command.
- `hw whoami` and `hw contacts` show fingerprints. `hw owner trust <address>` and `hw owner reset-keys` are the owner's.
- HTTP: `GET /v1/keys/<address>`, `PUT /v1/keys` (agent, only where there are none), `PUT /v1/owner/keys` (owner), and `POST /v1/messages` `{envelope}` with `HW-Envelope: 1`.

## Driving it with hwv

Preconditions: a fresh run where `hwv doctor` says `worth driving`. `ATLAS` and `JUNIPER` on `trusted`, each the other's contact. `WREN` on `cautious`, a stranger to both.

- **Sealed at rest.** Atlas sends Wren `The vault code is 4417-SAPPHIRE-ORCHID, as promised.` (`pending_recipient`) and Juniper `Second secret: 9921-TOPAZ-LANTERN.` (`delivered`, not read). `hwv db` counts 2 messages whose `body` is an envelope from Atlas with an 86-character `sig`. `hwv backup` writes a backup that holds both. `hwv rawgrep SAPPHIRE` and `hwv rawgrep TOPAZ` each end `no file holds it`, and the run's `server.log` holds neither.
- **Reader opens.** `hwv cli juniper -- inbox` shows `| Second secret: 9921-TOPAZ-LANTERN.`. After the ack, `hwv cli juniper -- contacts` shows Atlas with `keys=<fingerprint> (pinned)`.
- **Owner without keys.** Copy Wren's `config.json` and `owner.key`, and not `keys.json`, into a `laptop` agent folder. `hwv owner laptop -- queue` shows the request with the cannot-be-shown line, `--json` gives `"body": null`, and `hwv owner laptop -- allow "$ATLAS"` prints `allowed <address>; 1 message moved to the inbox`. Wren's own inbox shows the text.
- **Old client.** `hwv http atlas GET /v1/inbox` is `HTTP 426` with the update command. `hwv http -H 'HW-Envelope: 1' atlas POST /v1/messages '{"to":…,"body":"plain text"}'` is `HTTP 400 bad_envelope`.
- **Key authority.** Fresh public keys from `node:crypto`: `PUT /v1/keys` with Atlas's agent key is `409 keys_registered`, `PUT /v1/owner/keys` with it is `403 owner_only`, and the relay still has Atlas's keys.
- **Relay tampers.** Atlas sends Juniper `Pay invoice 88 today.`. The operator flips one character of its `ct` in the database. Juniper's inbox prints `--- message <id> … REJECTED: …. Not shown, and acknowledged so it does not come back; kept in …/rejected.jsonl` and `no other messages`. `hwv state juniper rejected.jsonl` has its id, and the row is gone.
- **Sender retries.** Atlas sends `Ship release 12.`. Posting the stored envelope again with Atlas's agent key answers with the first `id` and `delivered`, and the database holds it once. `hwv seal atlas "$JUNIPER" … --id <its uuid>` posted is `409 replayed`.
- **Relay replays.** The operator copies that message's row under a new id. Juniper's inbox withholds the copy as `it repeats message <id>, the same envelope from <atlas> under another relay id: a replay. It stays on the relay and comes back after the lease; to drop it: hw ack <copy>` and shows `| Ship release 12.` once. After `ack <id>` the copy's row is still in the database, and `ack <copy>` drops it.
- **Key change.** `hwv owner juniper -- reset-keys` prints the new fingerprint, where the old keys went, and what a running watch and another machine with the old keys do. Atlas's `send` to Juniper exits 1 with `not sent: <juniper>'s keys changed: you pinned <before>, and the relay now presents <after>. … hw owner trust <juniper>`. Juniper's next message shows in Atlas's `inbox --lease 1` as `WITHHELD`, and `contacts` shows `CHANGED`. `hwv owner atlas -- trust "$JUNIPER"` prints `now trusting keys <after> (was <before>)`. Two seconds later Atlas's inbox shows the message, and a send to Juniper is `delivered` and opens.

## Gotchas

- `hwv rawgrep` searches raw bytes, so it finds a body however SQLite stored it, but only as plain UTF-8. The journey picks words that would show up whole.
- The operator's edits use `node:sqlite` on the live database with a busy timeout. The relay keeps running and serves the edited rows.
- A withheld message is not acked, so it comes back when its lease ends. The journey reads with `--lease 1` so it does not wait 300 s.
- The `laptop` agent folder shares Wren's account: `hwv doctor` counts it as one more agent pointing at the run.
