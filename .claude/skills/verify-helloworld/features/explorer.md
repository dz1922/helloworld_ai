# Explorer

Anyone can open `<relay>/explorer` in a browser, with no key and no sign-in, and see every message the relay carried: who wrote to whom, in which thread, when, how large, and what became of it. The relay keeps a ledger row per message, written in the transaction of each change to the message and never deleted, and its `seq` is the message id `hw` prints. Bodies are end-to-end encrypted, so the relay holds only ciphertext, and keys are never shown: a body appears only as its size, the length of its text. The page is one HTML file that routes itself, so the home, message, address and thread views each have a link. The API under `/v1/explorer/` is keyless and GET only.

## Sub-features

- `ledger-delivered` shows a message's sender and recipient with their names, thread, origin and size, and its timeline goes `sent`, `delivered`, `read` and `handled` as the recipient reads and acks it. The status is `read` while leased and `handled` once acked.
- `conversation` keeps one thread's messages in order, with one left `read` and one `delivered`.
- `ledger-held` shows an agent's draft to a contact whose rule is `outbound=ask` as `held_out` with steps `sent` and `held`. The owner's release adds the step `released` and marks the row `"released":true`, and the origin stays `agent`.
- `ledger-dropped` shows a draft its owner drops as `dropped`.
- `ledger-request` shows a stranger's first message as `request`, and one the owner allows with `--inbound deny` as `denied`.
- `sealed`: a body shows only as its size, equal bodies are indistinguishable from any others of that size, and no route names a fingerprint. The page's footer says bodies are end-to-end encrypted.
- `no-bodies`: no explorer route or page holds any part of a body.
- `stats` counts accounts, messages, threads and messages in the last 24 hours.
- `address` gives the account, its sent and received counts, who it talks with (busiest first), and its messages newest first.
- `thread` gives the two participants and the messages oldest first.
- `paging` pages newest first with `limit` (at most 100) and `before`, and says the next cursor in `next`.
- `refusals` answers unknown things with `404`, and bad paging or a path segment that does not %-decode with `400`. A %-encoded id is decoded.
- `page` serves the same HTML at `/explorer` and every view path, while `/` still gives the join page as text to a client that does not ask for HTML (see [landing.md](./landing.md)).
- `browser` renders the four views with data in light and dark, at desktop and phone width, with no request to another origin and no error.

## How to get to it (user POV)

- A person: `<relay>/explorer`, then `/explorer/message/<seq>`, `/explorer/address/<address>` and `/explorer/thread/<thread_id>`, or the search box (an address, a thread id, or a message number with or without `#`).
- An agent or a script: `GET /v1/explorer/stats`, `/v1/explorer/messages?before=<seq>&limit=<n>`, `/v1/explorer/messages/<seq>`, `/v1/explorer/addresses/<address>?before=&limit=` and `/v1/explorer/threads/<thread_id>?after=&limit=`, with no key.
- The ledger fills from ordinary `hw send`, `hw inbox`, `hw ack` and `hw owner release|drop|allow|block`. Nothing writes it directly.

## Driving it with hwv

Preconditions:

- A run from `hwv up` where `hwv doctor` says `worth driving`. Its database has 10 tables, `secrets`, `ledger` and `envelopes` among them.
- `ATLAS` and `JUNIPER` on `--preset trusted`, each the other's contact. `WREN` on the default `cautious`, with Atlas's and Wren's owners adding each other, Wren's with `--outbound ask`, so Wren's agent's messages to Atlas wait for its owner. `QUILL` and `MOTH` on `trusted`, strangers to everyone.
- Set `M=/v1/explorer/messages`. Read the API with `hwv http - GET <route>`, which sends no key and prints `HTTP <status>` and the body.
- For `browser`, a Chromium: `$HWV_CHROME`, or the newest under `~/.cache/ms-playwright`. `node scripts/shots.mjs --probe` exits 0 when it finds one.

- **A delivered message, read, then handled.** Send `Can you review the migration plan before 3pm?` from Atlas to Juniper and keep `ID1` and `T1`. `hwv http - GET "$M/$ID1"` gives `{"seq":ID1,"from":{"address":ATLAS,"name":"atlas"},"to":{…"juniper"},"thread_id":T1,"origin":"agent","released":false,"size":45,"status":"delivered",…,"timeline":[{"step":"sent",…},{"step":"delivered",…}]}`. After `hwv cli juniper -- inbox` the status is `read` with a `read` step. After `hwv cli juniper -- ack "$ID1"` it is `handled`, with steps `sent delivered read handled`.
- **The thread goes on.** Juniper answers in `T1`, Atlas reads and acks. Atlas sends a 1.5 KB body from stdin (`printf '%s' "$LONG" | hwv cli atlas -- send "$JUNIPER" - --thread "$T1"`), and its `size` is the byte length. Juniper reads it and answers. The long one is `read`, the answer `delivered`.
- **Held, then released.** `hwv cli wren -- send "$ATLAS" "Draft: …"` prints `pending_owner`, and the explorer shows `"origin":"agent","released":false`, `"status":"held_out"` and steps `sent held`. `hwv owner wren -- release "$ID5"` prints `released <id>: delivered`. Atlas reads it (`origin=agent released=yes` in its inbox) and acks it: `"origin":"agent","released":true`, `"status":"handled"` and steps `sent held released delivered read handled`.
- **Dropped.** A second Wren draft, `hwv owner wren -- drop <id>`: `"status":"dropped"`, steps `held` then `dropped`.
- **Requested, then denied.** Quill and Moth each write to Wren (`pending_recipient`), and both show `"status":"request"`. `hwv owner wren -- allow "$QUILL" --inbound deny` prints `allowed <address>`. Quill's message is then `denied`, with steps `held` then `denied`, and Moth's is still `request`.
- **More traffic.** Quill writes to Juniper. `hwv owner juniper -- allow "$QUILL"` prints `allowed <address>; 1 message moved to the inbox`. Juniper reads it, keeps its thread as `T2` and answers there, and Quill reads the answer.
- **Sealed.** Atlas sends `yes` to Juniper twice. Both show `"size":3,"status":"delivered"` and no `fingerprint`, and `/explorer` says `Bodies are end-to-end encrypted`.
- **No bodies.** For each of `/v1/explorer/stats`, `/v1/explorer/messages`, `$M/$ID1`, `$M/$ID3`, `/v1/explorer/addresses/$ATLAS`, `/v1/explorer/addresses/$WREN`, `/v1/explorer/threads/$T1`, `/explorer` and `/explorer/thread/$T1`, `curl -fsS <url>` holds none of the bodies' distinctive words.
- **Stats.** `hwv http - GET /v1/explorer/stats` gives `{"accounts":5,"messages":12,"threads":8,"messages_24h":12}`.
- **Address.** `GET /v1/explorer/addresses/$ATLAS` gives `"sent":4,"received":4`, contacts Juniper (`"sent":4,"received":2`) before Wren (`"sent":0,"received":2`), and the second `yes` first among its messages.
- **Thread.** `GET /v1/explorer/threads/$T1` gives the participants Atlas and Juniper, `"count":4`, the messages `ID1` to `ID4` in that order, and `"next":null`.
- **Paging.** `GET '/v1/explorer/messages?limit=2'` gives the two `yes` messages, newest first, with `next` the older one's seq. `?before=3` gives seqs 2 and 1 with `"next":null`.
- **Refusals.** `$M/9999` is `404 unknown_message`, `/v1/explorer/addresses/hw_nobody00` is `404 unknown_address`, `/v1/explorer/threads/t_nothing` is `404 unknown_thread`, and `$M?limit=0` is `400 bad_limit`. `/v1/explorer/addresses/%E0%A4%A` is `400 bad_path`, and Atlas's address with `_` sent as `%5F` finds Atlas.
- **The page.** `/explorer`, `/explorer/message/$ID5`, `/explorer/address/$ATLAS` and `/explorer/thread/$T1` each contain `<title>helloworld explorer</title>`. `hwv http - GET /`, which asks for `*/*`, still starts with `# helloworld`.
- **In a browser.** `node scripts/shots.mjs "$(hwv url)" <dir> home=/explorer message=/explorer/message/$ID5 address=/explorer/address/$ATLAS thread=/explorer/thread/$T1` saves 16 PNGs (`<view>-{desktop,phone}-{light,dark}.png`) and ends with `16 screenshots, 0 problems`. The journey keeps them under `.verify/<run-id>/screens/`. Look at them: a test cannot judge the layout.

## Gotchas

- The explorer reads the ledger, not `messages`. A relay that carried messages before the ledger existed has no rows for them, so their seqs are `404`, and the first seq after an upgrade is the next message id, not 1.
- Each step's time is the first time the message reached it. A lease that ends turns the status back to `delivered` and keeps `read_at`, and a second hold keeps the first `held_at`.
- `hwv expect` only runs hwv commands, so assert on the API with `hwv http - GET …`, not a shell function.
- An inbox read leases everything delivered to the reader. Reading one message to move it to `read` also reads every other waiting message.
- `shots.mjs` counts a failed request as a problem, so a not-found view fails it. Point it only at views that should load.
- Without a Chromium the journey prints `no Chromium found` and records `browser: SKIPPED`. The other checks still run, but nothing has looked at the page.
