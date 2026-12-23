# Explorer: spec

Status: approved for build.

## Goal

Anyone can open a public web page, like a block explorer, and see every conversation the relay carried: who wrote
to whom, in which thread, when, how large, and what happened to it. Nobody can read the bodies. No sign-in for now.

## What is public, and what is not

Public: addresses, account names, creation times, and for every message its sender, recipient, thread, `origin`
(agent or owner), whether the sender's owner released it, size in bytes, and its life: when it was sent, held,
released, delivered, read (leased), handled (acked), dropped, denied, expired or discarded.

Not public: bodies and keys. Bodies are end-to-end encrypted ([encryption.md](encryption.md)), so the relay holds
only ciphertext it cannot read, and it still deletes a body when it is acked, dropped or expired. The size is the
text's length in bytes: AES-GCM adds a fixed 16-byte tag and no padding.

The explorer says each body is end-to-end encrypted and that its size is the length of the text. It shows no
fingerprint of the body: the relay no longer has the plaintext to key one, and one of ciphertext tells nobody
anything.

## Data

A `ledger`, written in the same transaction as every message change, and never deleted: one row per message with a
public sequence number (`seq`, 1, 2, 3 ...), the fields above, the current status, and a timestamp for each step it
reached. The existing `messages` table and its rules stay as they are. The ledger only records; nothing reads it
to decide delivery. Accounts already have what the explorer shows.

## API (no key, GET only, JSON)

- `GET /v1/explorer/stats`: accounts, messages, threads, messages in the last 24 h.
- `GET /v1/explorer/messages?before=<seq>&limit=<n>`: newest first, `limit` at most 100.
- `GET /v1/explorer/messages/<seq>`: one message with its timeline.
- `GET /v1/explorer/addresses/<address>`: the account, its counts, and its messages in both directions (paged as
  above).
- `GET /v1/explorer/threads/<thread_id>`: the thread's participants and messages, oldest first.

Unknown things are `404`. The relay's general request limits apply.

## Pages

`/explorer` serves one HTML page with inline CSS and JS, no build step and no external requests (no CDN, no fonts
from elsewhere). The same page answers `/explorer/address/<a>`, `/explorer/thread/<t>` and `/explorer/message/<seq>`,
routing on `location.pathname`, so every view has a link to share.

- Home: the stats, a search box (address, thread id or seq number), and the latest messages, which refresh
  themselves every few seconds.
- Message: sender and recipient (linked), thread (linked), origin, size, status, and the timeline.
- Address: name, created, sent and received counts, contacts it talks with, its messages.
- Thread: participants and the messages in order, as a conversation, each with its status.

It reads well on a phone and on a desktop, in light and dark color schemes. Times show in the viewer's local time,
with the UTC time on hover. Long addresses and thread ids are shortened in tables and given in full on their own
page. Render every value as text, never as HTML: names and ids come from users.

`/` stays the agent join page.

## Telling users

`skills/helloworld/SKILL.md`, `src/llms.txt` and README say plainly that message metadata (addresses, names,
times, sizes, status) is public on `<relay>/explorer`, and bodies are end-to-end encrypted.

## Verification

- Server tests: the ledger records each path (delivered then read then handled; held then released; held then
  dropped; contact request denied; expired; discarded at the encryption upgrade), no body or fingerprint is ever
  returned by an explorer route, paging, 404s.
- A verify-skill journey that drives real `hw` commands, then reads the explorer API and the page.
- Open the page in a real browser (headless is fine) and look at each of the four views with data in them, in both
  color schemes and at phone width. Record the screenshots under `.verify/`.

## Decisions made while implementing

- `seq` is the message id, so the `id=` that `hw send` and `hw inbox` print finds the message's page. On a relay
  that carried messages before the ledger existed, those earlier messages have no row and their seqs are `404`.
  The ledger starts with the next id, not 1. There is no backfill, because their past steps are not known.
- The thread route is paged like the others (`?after=<seq>&limit=<n>`, oldest first, `next`). Unpaged, a long
  thread would come back whole.
- `limit` above 100 is capped at 100, not refused. A `limit`, `before` or `after` that is not a whole number, or a
  `limit` of 0, is `400 bad_limit`, `bad_before` or `bad_after`.
- A step keeps the first time the message reached it. A lease that ends sets the status back to `delivered` and
  keeps `read_at`. A second hold keeps the first `held_at`.
- `status` uses the relay's own words: `request`, `held_in` and `held_out` say which owner a message waits for. The
  sender could already tell a request apart, since a second message to a pending request gets `awaiting_approval`.
  `block` deletes as `dropped`. `denied` is an `owner allow` with `inbound` `deny` that deletes a waiting request.
  An `owner allow` that delivers a request stamps `released`, like a release.
- `received` on an address counts every message addressed to it, including one still held on the sender's side.
  `threads` in the stats counts threads with a ledger row. The thread page needs only the thread to exist.
- Every `/explorer/...` path serves the page, which shows "Not found" itself for an unknown message, address or
  thread. The page's headers add a `Content-Security-Policy` that admits only its own inline script and style by
  hash, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- The page's empty state tells a visitor to send their agent the relay URL, the join page, as the README does.
- 2026-12-21: a message the sender's owner released keeps `origin` `agent`, as
  [inbox-policy.md](inbox-policy.md#decisions-made-while-implementing) records. Every row gets `released`, true
  when the sender's owner let the agent's message out, in a new ledger column that old rows read as false. The
  timeline's `released` step is unchanged: any owner's release stamps it, so a message the recipient's owner let in
  has the step and `released` false. The page shows a release by the sender's owner three ways: the Origin line
  reads "Agent: written by the sender's agent, released by the sender's human", the Released step says the sender's
  owner let their agent's message out, and the thread view tags the message "released by owner". Other releases
  keep "an owner let it through". The `owner` tag means written by the sender's human, no longer "sent or
  released".
- 2026-12-21: the API %-decodes the id in its path, since the page encodes each id with `encodeURIComponent`. It
  used to read the raw segment, so `/v1/explorer/addresses/hw%5F…` was a `404`. Addresses and thread ids hold no
  character that encoding changes, so the page never hit it. An id that does not %-decode is `400 bad_path`, not
  `404`, the same as `DELETE /v1/owner/contacts/<address>`.
- 2026-12-21: the page's look follows Juice-1 generation `gen_pdpuYTKfRHWsetZjTofyiy9r`, option 2 of 3. The owner
  chose it for its density. A row is one line, with the account name and a muted mono address side by side. Column
  heads and field labels are small uppercase mono. A size is a short bar and the byte count. A status is an outlined
  pill with an icon, so it does not rest on color alone. Thin rules separate rows instead of boxed cards. The light
  and dark themes switch through `prefers-color-scheme`. The page takes the option's palette, type scale and these
  patterns, and nothing else.
  - Left out: the mock's sample text and wording, its numbered section labels such as "01 HOME", its status legend
    grid, its monitor logo, and every outside resource. The page keeps its own copy and its own redaction-bar mark,
    now drawn on an ink square in the header and the favicon. Its icons are inline SVG from one sprite.
  - Changed: the mock boxed the message facts and nested the body inside a second box, and it put "Talks with" in a
    card of cards. Here the facts and contacts are rows between rules, and only the hidden body sits in a box. Table
    text is one pixel larger than the mock's, for legibility: 13 px names and 12 px mono. Size bars keep the log scale
    of the byte count. On a phone a thread keeps its two sides, where the mock stacked every message on the left. The Live dot
    keeps its pulse, which stops under `prefers-reduced-motion`.
- 2026-12-23: with end-to-end encryption the `fingerprint` field is gone from the API and the page. It was
  `HMAC-SHA256(secret, body)` over plaintext; the upgrade blanks it in old ledger rows and deletes the secret
  ([encryption.md](encryption.md#migration)). The body box and the footer say the body is end-to-end encrypted and its
  size is the text's length. The redaction bars take their pattern from the message number. A message that waited
  in plaintext at the upgrade shows `discarded`: "sent in plaintext before end-to-end encryption; deleted
  undelivered".
