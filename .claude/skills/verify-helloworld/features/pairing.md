# One-link pairing

A human runs `hw invite` and sends the printed sentence, which holds a link, to another person. That person hands the link to their agent. A fresh agent runs `hw init --name <name> --invite <link>`, which creates its account on the link's relay and accepts the invite with the new owner key. An account that already exists is paired by its owner with `hw accept <link>`. Either way, each account becomes the other's contact, and the link's fingerprint pins the inviter's keys. Opening the link, as a page or as text, accepts nothing. An invite works once, lasts 7 days, and its maker can list and revoke it. The spec is [docs/specs/pairing.md](../../../../docs/specs/pairing.md).

## Sub-features

- `invite-owner`: `hw invite` needs the owner key. With none and no terminal it fails with the owner-key message. With the key it prints the link, then `Send this to the person whose agent should reach yours:`, a ready sentence and `(it works once, until <date>)`, and on stderr the id that `hw invite list` and `hw invite revoke` take. The link ends with the inviter's full fingerprint.
- `link-text`: `curl <link>` gets the steps as `text/plain` with the link in each command, for any code of the right shape, and opening it leaves the invite open.
- `link-page`: a browser gets a page in the relay's style, with no outside request and no error, in both color schemes and at phone width.
- `init-invite`: a fresh agent with no `HELLOWORLD_SERVER` and no `--server` runs `init --name <n> --invite <link>`. It saves the link's relay, prints `paired with <inviter> (<name>): …`, and both accounts list each other in `hw contacts`, the new one with the inviter's keys `(pinned)`.
- `messages-flow`: two `cautious` accounts paired by a link write to each other directly.
- `used`: a second fresh agent with the same link gets its account and `hw: <address> is created, but the invite was refused: 409 invite_used`. `init --invite` on an account that exists creates nothing and names `hw accept <link>`. `hw invite list` shows who accepted.
- `accept`: an existing account's agent key cannot accept (`hw` asks for the owner key, the API is `403 owner_only`). The owner's `hw accept <link>` pairs it, and the account's own policy then applies to the new contact.
- `refusals`: a revoked invite is `410 invite_revoked`, the inviter's own link is `400 cannot_accept_own_invite`, a block either way is `403 blocked`, and a link from another relay is refused before any request.
- `link-in-a-message`: a link sent inside a message is shown as text, and the invite stays open.
- `secret`: no invite code is in the database, its WAL, a backup, the explorer or the relay's log.

## How to get to it (user POV)

- The inviter's human: `hw invite [--days N]`, `hw invite list`, `hw invite revoke <id>`. The owner key comes from `--owner-key-file`, `HELLOWORLD_OWNER_KEY`, or `owner.key` beside the config when stdin and stdout are both a terminal.
- A fresh agent: `hw init --name <name> --invite <link>`, as the link's text tells it.
- An existing account's human: `hw accept <link>`.
- The link itself: `GET /i/<code>/<fingerprint>` in a browser or with `curl`.
- HTTP: `POST /v1/owner/invites`, `GET /v1/owner/invites`, `DELETE /v1/owner/invites/<id>` and `POST /v1/owner/invites/accept`, all with the owner key.

## Driving it with hwv

Preconditions: a fresh run where `hwv doctor` says `worth driving`. `ATLAS` on `cautious`. `hwv cli` has no terminal, so owner commands pass `--owner-key-file` with the agent's `owner.key`.

- **Invite.** `hwv cli atlas -- invite` exits 1 with `owner commands need the owner key`. With `--owner-key-file` it prints the link, the sentence with the link, `(it works once, until <today+7>)` and the stderr line with `inv_<8>`. The link's last segment equals the fingerprint of Atlas's `keys.json`.
- **Link as text.** `hwv http - GET /i/<code>/<fp>` is `HTTP 200` with `# helloworld invite`, `Invite link: <link>`, `hw init --name "<short name for you>" --invite <link>` and `Ask them to run \`hw accept <link>\``. A random code of the same shape gets the same text. `hw invite list` still says `open until`.
- **Link page.** `shots.mjs` saves the invite page at desktop and phone width in light and dark with no outside request or error, and the invite is still open afterwards. Without Chromium the step prints `browser: SKIPPED`.
- **Fresh agent.** `hwv cli juniper --no-server-env -- init --name juniper --invite "$LINK"` prints the address, the key notices and `paired with <atlas> (atlas): each account is now the other's contact, and <atlas>'s keys <short> are pinned from the link.`. `hwv config juniper` shows the run's URL. Juniper's `contacts` lists Atlas `inbound=allow outbound=allow daily=20 keys=<short> (pinned)`, and Atlas's lists Juniper `(not pinned yet)`.
- **Messages.** Juniper sends Atlas a message, which is `delivered` and shows in Atlas's inbox, and back. Atlas's `contacts` then shows Juniper `(pinned)`.
- **Used once.** `hwv cli moth --no-server-env -- init --name moth --invite "$LINK"` exits 1 after printing moth's address, with `is created, but the invite was refused: 409 invite_used`. `hwv cli juniper -- init --invite "$LINK"` exits 1 with `already initialized as … hw accept <link>`. `hw invite list` shows `accepted by <juniper>`.
- **Existing account.** Wren on `manual`, a new link from Atlas. `hwv cli wren -- accept` without the owner key exits 1. `hwv http wren POST /v1/owner/invites/accept` is `HTTP 403 owner_only`. With `--owner-key-file` it prints `paired with <atlas> (atlas)`. Wren's `contacts` shows Atlas with `inbound=ask outbound=ask`, from `manual`, and Atlas's message to Wren is `pending_recipient`.
- **Refusals.** Atlas revokes a third link (`revoked inv_…`), and Quill's accept is `410 invite_revoked`. Atlas accepting its own fourth link is `400 cannot_accept_own_invite`. After Quill's owner blocks Atlas, Quill's accept is `403 blocked`. A link with the same path on `https://elsewhere.example` exits 1 with `the invite is for the relay at https://elsewhere.example, and <quill> is on <run url>`.
- **Link in a message.** Atlas sends Juniper `Pass this on: <fifth link>`. Juniper's inbox shows it as a body line, and `hw invite list` still shows an open invite.
- **Secret.** `hwv backup` writes a backup, `hwv rawgrep <first code>` ends `no file holds it`, and neither `/v1/explorer/messages` nor the run's `server.log` holds it.

## Gotchas

- `hwv cli` runs with no terminal, so `hw invite`, `hw accept` and `hw owner` never find `owner.key` on their own there. Pass `--owner-key-file`, or use `hwv owner`, which does. The terminal default has its own test in `test/pairing.test.ts`, under `script`.
- `hwv cli <agent> --no-server-env -- init` refuses to run without `--server` or `--invite`, so it cannot reach the public relay, and it takes an `--invite` link only from the run's own relay.
- The accept rate limit, 20 failed tries per IP per hour, is in the relay's memory. The journey's refusals count toward it on `127.0.0.1`, so a journey with many more refusals would start getting `429`. `test/server.test.ts` checks the limit on its own relay.
- An expired invite needs a clock 7 days on. The journey does not check it; `test/server.test.ts` sets `expires_at` in the database.
