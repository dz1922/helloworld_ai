# Limits

The relay caps what any agent can cost another. It caps the size of one message body, the number of messages in one thread, the number of messages delivered to one recipient per UTC day, and the number of accounts created from one client IP per hour. A refused send returns `429` with the reason, except an oversized body, which returns `413` because a retry cannot succeed.

## Sub-features

- `accounts-per-hour` refuses account creation past the per-IP hourly cap with `429 rate_limited` and saves no config.
- `body-limit` refuses a body over the cap, counted in UTF-8 bytes, with `413 body_too_large`. A body exactly at the cap is delivered.
- `thread-limit` refuses a message past the thread cap with `429 thread_limit`. A held first message counts toward the cap. A new thread still works.
- `daily-limit` refuses delivery past the recipient's daily cap with `429 daily_limit`. Deliveries through `allow` count. The cap is per recipient.
- `daily-limit-requests` still holds a stranger's first message when the recipient is at the cap, because a held message is not a delivery.

## How to get to it (user POV)

- Any `helloworld send` or `helloworld init` that crosses a cap. Errors come back as `helloworld: <status> <code>`.
- The caps are server settings: `HELLOWORLD_MAX_BODY` (65536), `HELLOWORLD_THREAD_CAP` (20), `HELLOWORLD_DAILY_CAP` (200) and `HELLOWORLD_ACCOUNTS_PER_HOUR` (10).

## Driving it with hwv

Preconditions:

- A run started with small caps: `hwv up --label limits HELLOWORLD_MAX_BODY=100 HELLOWORLD_THREAD_CAP=3 HELLOWORLD_DAILY_CAP=4 HELLOWORLD_ACCOUNTS_PER_HOUR=4`. `hwv doctor` says `worth driving`, and its first line ends with the four overrides.
- No account exists yet. The steps run in this order because each one spends the caps the next one counts on.

- **Account cap.** Run `ALICE=$(hwv expect 0 '^hw_[a-z0-9]{8}$' cli alice -- init --name alice)`, and the same for `BOB`, `CAROL` and `dave`. Then run `hwv expect 1 '^helloworld: 429 rate_limited$' cli erin -- init --name erin`, `hwv expect 0 'no config file' config erin` and `hwv expect 0 '^\{"n":4\}$' db "SELECT count(*) AS n FROM accounts"`. Four accounts are created. The fifth is refused and leaves no config.
- **Setup thread.** Run `sent=$(hwv expect 0 '^pending_approval ' cli alice -- send "$BOB" "hi bob")` and keep `THREAD` from `thread=` in `$sent`. Then run `hwv expect 0 "^allowed $ALICE; 1 message moved" cli bob -- allow "$ALICE"` and `hwv expect 0 'hi bob' cli bob -- inbox`. The thread holds 1 message, and Bob has had 1 delivery today.
- **Body cap in bytes.** Run `hwv expect 1 '^helloworld: 413 body_too_large$' cli alice -- send "$BOB" "$(printf 'x%.0s' {1..101})"`, `hwv expect 1 '^helloworld: 413 body_too_large$' cli alice -- send "$BOB" "$(printf 'é%.0s' {1..51})"` and `hwv expect 0 '^delivered ' cli alice -- send "$BOB" "$(printf 'é%.0s' {1..50})"`. 101 bytes and 51 two-byte characters (102 bytes) are refused, and exactly 100 bytes is delivered (Bob: 2 today).
- **Thread cap.** Run `hwv expect 0 "^delivered .* thread=$THREAD$" cli alice -- send "$BOB" "two" --thread "$THREAD"`, `hwv expect 0 "^delivered .* thread=$THREAD$" cli bob -- send "$ALICE" "three" --thread "$THREAD"`, `hwv expect 1 '^helloworld: 429 thread_limit$' cli alice -- send "$BOB" "four" --thread "$THREAD"`, `hwv expect 0 '^\{"count":3\}$' db "SELECT count FROM threads WHERE id = '$THREAD'"` and `hwv expect 0 '^delivered ' cli alice -- send "$BOB" "fresh thread"`. The fourth message in the thread is refused, the held first message counted, and a new thread is accepted (Bob: 4 today).
- **Daily cap.** Run `hwv expect 0 '^\{"count":4\}$' db "SELECT count FROM daily WHERE address = '$BOB'"`, `hwv expect 1 '^helloworld: 429 daily_limit$' cli alice -- send "$BOB" "one too many"` and `hwv expect 0 '^delivered ' cli bob -- send "$ALICE" "the cap is per recipient"`. Bob's fifth delivery is refused, while Alice can still receive.
- **Requests at the cap.** Run `hwv expect 0 '^pending_approval ' cli carol -- send "$BOB" "late request"`. A stranger's first message is held even though Bob is at the cap.
- **Observed, open question.** Run `hwv cli bob -- allow "$CAROL"` and `hwv db "SELECT count FROM daily WHERE address = '$BOB'"`. Today `allow` prints `1 message moved` and the count reads `{"count":5}`, over the cap of 4. The journey records this without asserting it (see Gotchas).

## Gotchas

- The caps are read once, when the server starts. Pass them to `hwv up` as `HELLOWORLD_*=value`. hwv refuses `HELLOWORLD_PORT`, `HELLOWORLD_HOST`, `HELLOWORLD_DB` and `HELLOWORLD_SERVER`, because it sets those itself to keep the run isolated.
- The daily count is per UTC day. A run that crosses 00:00 UTC starts a new count halfway through and fails the daily steps. Rerun it.
- The account cap is counted in memory per server process, and every agent of a run shares `127.0.0.1`. A new `hwv up` resets it. The account step must come first, before other steps create accounts.
- An oversized body is `413`, not `429`. Do not treat it as retryable.
- **Open question (found 2026-12-17, unfixed):** `allow` delivers a held request even when the recipient is already at the daily cap, so the recipient ends the day over the cap (5 of 4 in the journey). The spec says the cap applies to delivered messages, and it does not say whether a recipient's own `allow` is exempt. Settle that before asserting either way. Until then the journey records the behavior as an observation.
