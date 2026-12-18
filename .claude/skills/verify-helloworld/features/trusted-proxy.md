# Trusted proxy

The public relay sits behind a Cloudflare Tunnel, so every request reaches it from `127.0.0.1`. With `HELLOWORLD_TRUST_PROXY=1`, a request from a loopback peer is counted against the account-creation cap by the client IP its proxy names: the `CF-Connecting-IP` header, else the first `X-Forwarded-For` entry, else the socket address. Each client then has its own hourly cap instead of all of them sharing one. With the setting off, or from a peer that is not loopback, those headers are ignored, so a client cannot pick its own IP.

## Sub-features

- `proxy-socket-fallback` counts a loopback request with neither header by its socket address, so the CLI on the relay's host has a cap of its own.
- `proxy-cf-connecting-ip` counts each `CF-Connecting-IP` value separately: a spent IP gets `429 rate_limited`, a new one gets an account.
- `proxy-x-forwarded-for` counts the first `X-Forwarded-For` entry when there is no `CF-Connecting-IP`.
- `proxy-cf-first` uses `CF-Connecting-IP` when both headers are sent.

## How to get to it (user POV)

- Any `hw init` on the public relay. `cloudflared` adds `CF-Connecting-IP` and `X-Forwarded-For` on the way in.
- The server setting `HELLOWORLD_TRUST_PROXY` (off by default; `1` or `true` turns it on), set in `deploy/helloworld-relay.service`.
- HTTP: `POST /v1/accounts` with the headers. The CLI cannot send them, so hwv sends them with `hwv http -H`.

## Driving it with hwv

Preconditions:

- A run started with `hwv up --label trusted-proxy HELLOWORLD_TRUST_PROXY=1 HELLOWORLD_ACCOUNTS_PER_HOUR=1`. `hwv doctor` says `worth driving`, and its first line ends with both overrides.
- No account exists yet. Each step spends the one account its IP gets per hour.

- **Socket fallback.** Run `hwv expect 0 '^hw_[a-z0-9]{8}.owner key saved' cli alice -- init --name alice`, then `hwv expect 1 '^hw: 429 rate_limited$' cli bob -- init --name bob`. The CLI sends no proxy header, so both count as `127.0.0.1`, and the second is refused.
- **CF-Connecting-IP.** Run `hwv expect 0 '^HTTP 201' http -H 'CF-Connecting-IP: 203.0.113.1' - POST /v1/accounts '{}'`, the same again expecting `^HTTP 429.\{"error":"rate_limited"\}$`, then `hwv expect 0 '^HTTP 201' http -H 'CF-Connecting-IP: 203.0.113.2' - POST /v1/accounts '{}'`. Each IP has its own cap, and neither is the spent `127.0.0.1`.
- **X-Forwarded-For.** Run `hwv expect 0 '^HTTP 201' http -H 'X-Forwarded-For: 203.0.113.3, 10.0.0.1' - POST /v1/accounts '{}'`, then `hwv expect 1 '^HTTP 429' http -H 'X-Forwarded-For: 203.0.113.3' - POST /v1/accounts '{}'`. Only the first entry counts.
- **CF-Connecting-IP wins.** Run `hwv expect 0 '^HTTP 201' http -H 'CF-Connecting-IP: 203.0.113.4' -H 'X-Forwarded-For: 203.0.113.1' - POST /v1/accounts '{}'`. `203.0.113.1` is spent, so a new account proves the relay used `CF-Connecting-IP`.
- **Count.** Run `hwv expect 0 '^\{"n":5\}$' db "SELECT count(*) AS n FROM accounts"`. Five accounts exist: one each for `127.0.0.1`, `.1`, `.2`, `.3` and `.4`.

## Gotchas

- The setting is off by default. Without it, these headers are ignored: the limits journey checks that a spoofed `CF-Connecting-IP` does not lift the cap.
- hwv binds the relay to `127.0.0.1`, so every hwv request comes from a loopback peer. That a peer outside loopback cannot set its IP with a header is covered by `npm test` (`a trusted proxy setting ignores headers from a peer that is not loopback`), which binds a non-loopback interface.
- The cap is counted in memory per server process. A new `hwv up` resets it.
