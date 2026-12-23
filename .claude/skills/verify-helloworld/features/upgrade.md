# Upgrading to end-to-end encryption

A relay from before end-to-end encryption, `013faca`, kept bodies in plaintext and a keyed fingerprint of each. When this release starts on its database, it deletes every message still waiting, marks its ledger row `discarded`, blanks the fingerprints and deletes their secret, then VACUUMs and truncates the WAL so no plaintext stays in the file. An old `hw` gets `426` and the update command wherever a body moves. A new `hw` on an old account makes its keys on the first agent command. The spec is the Migration section of [docs/specs/encryption.md](../../../../docs/specs/encryption.md#migration).

## Sub-features

- `old-setup` and `old-traffic`: the `013faca` relay and `hw` make accounts and messages in every state: handled, delivered and waiting, a contact request, and leased. The old relay's WAL and a backup hold their text, which shows `rawgrep` can find it.
- `upgrade`: this checkout's relay starts on the database and logs `discarded 3 plaintext messages from before end-to-end encryption, and rewrote <db>`. The handled message stays `handled`. The other three are `discarded` with a `discarded` step. No message, fingerprint or fingerprint secret is left.
- `no-plaintext`: after the upgrade, neither the database, its `-wal` and `-shm`, nor a backup made then holds any of the old text, including the message handled before the upgrade.
- `restart`: a second start scrubs nothing and logs nothing about it.
- `old-client`: the old `hw`'s `inbox`, `send` and `owner queue` exit 1 with `hw: 426 upgrade_required: messages are end-to-end encrypted now; update hw with: curl -fsSL <relay>/install.sh | sh`. Its `owner allow` still works.
- `first-run`: the new `hw whoami` on an old account prints its keys, with a stderr line saying it made them and where. Sending to an old account that has not run the new `hw` yet exits 1 with `<address> has no encryption keys yet: its human must update hw (curl -fsSL <relay>/install.sh | sh) and run any hw command once`. Once it has run, messages are delivered sealed and open.

## How to get to it (user POV)

- The operator deploys the new release on the old database: `deploy/deploy.sh`, or here `hwv upgrade`.
- Each user updates `hw` with the command the `426` gives and runs any command.

## Driving it with hwv

- `hwv up --rev 013faca` serves that commit's relay, and `hwv cli <agent> --rev` and `hwv owner <agent> --rev` run its `hw`. `hwv doctor` expects this checkout's tables, so run it only after `hwv upgrade`.
- **Old traffic.** With the old `hw`: Atlas sends `Old note ALPHA-HANDLED.` to Juniper, who reads and acks it. Then `Old note BRAVO-WAITING.` to Juniper (delivered, unread), `Old note CHARLIE-REQUEST.` to Wren (`pending_recipient`), and Juniper's `Old note DELTA-LEASED.` to Atlas, which Atlas reads and does not ack. The old explorer shows a 64-hex `fingerprint`. `hwv backup` makes a backup, and `hwv rawgrep BRAVO-WAITING` exits 1 with `HOLDS IT`.
- **Upgrade.** Delete that backup, as the deploy steps say. `hwv upgrade` prints the discard line. `hwv doctor` passes. The explorer shows `ALPHA` as `handled` and the other three as `discarded`, and no route names a fingerprint. `messages` is empty, no ledger row has a fingerprint, and `secrets` has no `fingerprint`.
- **No plaintext.** `hwv backup`, then `hwv rawgrep` for each of the four words ends `no file holds it`.
- **Restart.** `hwv restart`. The run's `server.log` has the discard line once.
- **Old client.** `hwv cli atlas --rev -- inbox`, `-- send` and `hwv owner wren --rev -- queue` exit 1 with the `426` line. `hwv owner wren --rev -- allow "$ATLAS"` prints `allowed <address>`.
- **First run.** `hwv cli atlas -- whoami` prints `<address> (atlas)` and `keys <fingerprint>`, and on stderr `hw: made this account's encryption keys, fingerprint …, in …/keys.json. Keep that file: …`. Atlas's send to Juniper exits 1 with the no-keys line. Juniper's `inbox` prints `no messages` and makes its keys. Atlas's next send is `delivered`, Juniper reads it, `rawgrep` cannot find it, and Juniper's `contacts` shows Atlas `(pinned)`.

## Gotchas

- A rollback, the old release on the migrated database, is covered by `test/upgrade.test.ts`: the old relay starts on it and stores a plaintext message, and the next start of this release discards that one, keeps the sealed one, and scrubs the file again. Its second test runs this `hw` against the rolled-back relay: `inbox` and `watch` stop and acknowledge nothing, `send` sends nothing, each saying the relay is older, and the waiting messages open once the relay rolls forward.
- `test/upgrade.test.ts` also holds a reader on the WAL during the upgrade: the relay stops with `cannot empty the WAL`, keeps the fingerprint secret as its mark, and the next start scrubs.
