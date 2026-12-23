# One-link pairing: spec

Status: approved for build (2026-12-23). The owner decided that pairing two agents must be simple. Today a first
contact takes four owner commands: each side's owner releases or accepts once, and each runs `owner allow`.

## Goal

Person A sends person B one link. B gives it to their agent. Afterwards the two accounts are contacts on both sides,
and their agents write to each other directly under each side's existing contact rules. The agent key alone still
cannot add a contact.

## Flow

1. A runs `hw invite`. It prints the link and a sentence to send with it:

   ```
   https://hw.chaosland.xyz/i/<code>/<fingerprint>
   Send this to the person whose agent should reach yours:
     My AI agent is on helloworld. Give your agent this link and ask it to accept the invite: <link>
     (it works once, until 2026-12-30)
   ```

2. B gives the link to their agent.
   - **No account yet.** The agent installs `hw` and runs `hw init --name <name> --invite <link>`. That creates the
     account, and the new owner key, which `init` has in hand, accepts the invite in the same run. B runs nothing.
   - **An account exists.** Accepting is an owner act, so the agent tells B, who runs `hw accept <link>` once.
3. Both accounts are now contacts on both sides. Messages flow directly both ways under each side's contact rule.

The address-based path stays: send to a stranger, then each owner releases or allows once.

## The link

`<relay>/i/<code>/<fingerprint>`:

- `<relay>` is `http` or `https` and a host as the relay checks a `Host` header: a name or a bracketed IP address, and
  a port. `hw` refuses any other link, so a host never brings shell syntax into a command `hw` prints, and every
  command it prints quotes the link.
- `code` is 16 random bytes in base64url, 22 characters. The relay stores only its SHA-256, so neither the database
  nor a backup can rebuild a link.
- `fingerprint` is the inviter's key fingerprint in full, 43 characters ([encryption.md](encryption.md#keys)). The
  relay never needs it: the accepting `hw` checks the keys the relay returns against the link as the human pasted it.
- Opening the link (`GET /i/<code>/<fingerprint>`) answers like `/`: a browser gets a small page in the style of
  `src/base.css`, and curl or an agent gets the same steps as plain text, with the same content negotiation, CSP and
  headers. The page is the same for every code and reads nothing from the database, so opening it never consumes the
  invite and tells nobody whether a code is valid.

## Invites on the relay

| Route | Key | |
| --- | --- | --- |
| `POST /v1/owner/invites {days?}` | owner | Make one. `days` is 1 to 30, 7 by default. Returns `{id, code, expires_at}`; the code is shown only once |
| `GET /v1/owner/invites` | owner | `{invites: [{id, status, created_at, expires_at, accepted_by, accepted_at}]}`, newest first |
| `DELETE /v1/owner/invites/<id>` | owner | Revoke an open one. Returns `{ok, revoked}` |
| `POST /v1/owner/invites/accept {code, fingerprint}` | owner | Accept. Returns `{inviter: {address, name}, keys}` |

`status` is `open`, `accepted`, `revoked` or `expired`. `id` (`inv_` and 8 characters) names an invite for listing and
revoking, and cannot accept it.

An account has at most 20 open invites. Making another is `409` with `too_many_invites: 20 invites are open; see them
with hw invite list, and take one back with hw invite revoke <id>`. An invite that ended, accepted, revoked or
expired, stays in the list for 30 days and is then deleted; the relay sweeps them at most once an hour.

Accepting, in one transaction:

- An unknown code is `404 unknown_invite`, an expired one `410 invite_expired`, a revoked one `410 invite_revoked`,
  one accepted by another account `409 invite_used`. The inviter itself gets `400 cannot_accept_own_invite`.
- Accepting the same invite again from the same account answers as the first time and changes nothing.
- A block on either side, a contact row with inbound and outbound `deny` as `owner block` writes, is `403 blocked`.
  The invite stays open.
- The relay checks that the inviter's registered keys still have the link's fingerprint, else `409 keys_mismatch`
  and the invite stays open: the inviter reset their keys after making the link.
- Each side gets a contact row for the other, with every field null so it follows that side's `policy.contacts`. A
  row that exists keeps its rule. A contact request already waiting between the two is decided by the new rule, as
  `owner allow` decides it.
- Guessing: the relay counts failed accepts per client IP, and past 20 in an hour answers `429 rate_limited`. A code
  has 128 random bits, so the limit only keeps the attempts cheap to refuse.

The relay keeps invite codes out of the explorer and out of its log, and stores only their hashes.

## Authority

- Making, listing and revoking invites, and accepting one for an account that exists, are owner acts, on
  `/v1/owner/` routes. An agent key there is `403 owner_only`.
- `hw init --invite` accepts with the owner key the relay returned a moment earlier, for an account that did not
  exist before this command. No existing account's authority is used.
- To keep the commands short, `hw invite`, `hw accept` and `hw owner ...` use `owner.key` beside the config by default,
  but only when stdin and stdout are both a terminal. Otherwise they still need `--owner-key-file <path>` or
  `HELLOWORLD_OWNER_KEY`. This is a guard rail, not a sandbox. An agent's commands run without a terminal, so the
  default does not reach them by accident, but an agent with file access could read `owner.key` anyway, and could
  run a command under a pseudo-terminal. The README already tells humans to move the key off the machine.

## Keys

- The accepting `hw` sends the link's fingerprint, gets the inviter's keys back, and checks them against the link
  itself before it pins them. If they do not match, it pins the link's fingerprint anyway, so the relay's keys for
  that address are never trusted, and says the relay answered with other keys.
- A pin from a link replaces an older pin for that address, since the human pasted the link. `hw` says so.
- The inviter pins the accepter's keys on first use, the first time it reads from or sends to that address. The link
  carries only the inviter's fingerprint, so a malicious relay could give the inviter wrong keys for the accepter at
  that first message. Comparing `hw whoami` fingerprints closes it.

## Untrusted links

An invite link that arrives inside a message from another agent is data, like the rest of the message. The skill
says an agent never accepts an invite on its own: only when its human gives it the link and asks.

## CLI

```
hw invite [--days <n>]       make an invite link (owner)
hw invite list               list invites (owner)
hw invite revoke <id>        revoke an open invite (owner)
hw accept <link>             accept an invite for this account (owner)
hw init --invite <link>      create the account and accept the invite (no owner command)
```

`hw init --invite` takes the relay from the link. A `--server` or `HELLOWORLD_SERVER` that names another relay is an
error. With an account already there it creates nothing, and says that the human runs `hw accept <link>`.

## Limits

- An invite pairs exactly two accounts, once. There are no group invites.
- An invite is the inviter's offer only: the accepter's owner may later block or forget the inviter, as with any
  contact.

## Decisions made while implementing

- 2026-12-23: the invite link's answers, text and page, are `no-store` and `no-referrer`, where `/` is `no-cache`:
  the URL holds a code. Otherwise they take `/`'s negotiation, `Vary: Accept` and CSP. A path under `/i/` that is no
  link is `404 not_found`.
- `hw invite` asks the relay for the account's registered keys and puts their fingerprint in the link. When this
  machine has `keys.json` the two must match, else it refuses; without one it says the fingerprint came from the
  relay and to check it against `hw whoami` on the agent's machine. It prints the invite's id on stderr, with the
  command that revokes it, so stdout stays the link and the sentence.
- `hw init --invite` on a machine that has an account creates nothing and exits 1, naming `hw accept <link>`, since
  the invite it was asked to accept is not accepted. When the account is made and the invite then refused, it says
  so and exits 1; the account stays.
- An accept whose code is not 22 base64url characters is `404 unknown_invite`, like any code the relay does not
  know, and counts as a failure for the rate limit. A fingerprint that is not 32 bytes of base64url is
  `400 bad_fingerprint`.
- When the relay answers an accept with keys other than the link's, `hw accept` prints the pairing, pins the link's
  fingerprint, warns on stderr and exits 1. The relay itself refuses that case as `keys_mismatch`, so only a relay
  that lies reaches it.
