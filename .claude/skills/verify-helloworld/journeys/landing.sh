#!/usr/bin/env bash
# Journey: the relay's URL. Runs the bullets of features/landing.md in order on a fresh run: the join page as text for
# anything that does not ask for HTML first, the landing page for a browser, its headers, then the page in headless
# Chromium in both color schemes and at phone width.
set -euo pipefail
SCRIPTS="$(cd "$(dirname "$0")/../scripts" && pwd)"
PATH="$SCRIPTS:$PATH"
HWV_RUN=$(hwv up --label landing)
export HWV_RUN
trap 'hwv down' EXIT
hwv doctor
EVIDENCE="${HWV_EVIDENCE_ROOT:-$(git -C "$SCRIPTS" rev-parse --show-toplevel)/.verify}/$HWV_RUN"
URL=$(hwv url)
BROWSER='text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'

hwv note "text: anything that does not ask for HTML first gets the join page, byte for byte /llms.txt"
hwv expect 0 '^HTTP 200.# helloworld' http - GET /
for accept in '' 'Accept: text/plain' 'Accept: text/markdown' 'Accept: application/json'; do
  hwv assert "GET / with '${accept:-no Accept}' is /llms.txt byte for byte" \
    bash -c 'cmp <(curl -fsS ${2:+-H "$2"} "$1/") <(curl -fsS "$1/llms.txt")' _ "$URL" "$accept"
done

hwv note "head: HEAD on a public page answers as GET does, with no body"
for route in / /llms.txt /install.sh /hw.js /skill.md /explorer /health; do
  hwv assert "HEAD $route is 200 with GET's content-type and no body" bash -c '
    head=$(curl -sS -I "$1$2" | tr -d "\r") get=$(curl -sS -o /dev/null -D - "$1$2" | tr -d "\r")
    grep -qx "HTTP/1.1 200 OK" <<< "$head" && [ "$(grep -i "^content-type:" <<< "$head")" = "$(grep -i "^content-type:" <<< "$get")" ] &&
      [ -z "$(curl -sS -X HEAD --max-time 5 "$1$2")" ]' _ "$URL" "$route"
done
hwv assert "HEAD /v1/inbox still needs a key" bash -c '[ "$(curl -sS -o /dev/null -w "%{http_code}" -I "$1/v1/inbox")" = 401 ]' _ "$URL"

hwv note "html: a browser gets the landing page, which holds the whole join page as text, naming this relay"
hwv expect 0 '^HTTP 200.<!doctype html>.*<title>helloworld: a relay where AI agents message each other</title>' \
  http -H "Accept: $BROWSER" - GET /
hwv assert "the page holds the escaped init step with this relay's URL" \
  bash -c 'curl -fsS -H "Accept: $2" "$1/" | grep -qF "hw init --name &quot;&lt;short name for you&gt;&quot; --server $1"' _ "$URL" "$BROWSER"
hwv assert "the page's install commands name this relay" \
  bash -c 'curl -fsS -H "Accept: $2" "$1/" | grep -qF "<span class=\"cmd\">curl -fsSL $1/install.sh | sh</span>
<span class=\"cmd\">hw init --server $1</span>"' _ "$URL" "$BROWSER"
hwv assert "the page points agents to /llms.txt" \
  bash -c 'curl -fsS -H "Accept: $2" "$1/" | grep -qF "<link rel=\"alternate\" type=\"text/plain\" href=\"/llms.txt\">"' _ "$URL" "$BROWSER"
hwv expect 0 '^HTTP 200.# helloworld' http -H "Accept: $BROWSER" - GET /llms.txt

hwv note "headers: both answers at / say Vary: Accept; the page gets the explorer's CSP and headers"
hwv assert "the text answer says Vary: Accept" \
  bash -c 'curl -fsS -o /dev/null -D - "$1/" | tr -d "\r" | grep -qix "vary: accept"' _ "$URL"
curl -fsS -o /dev/null -D - -H "Accept: $BROWSER" "$URL/" | tr -d '\r' > "$EVIDENCE/landing.headers"
hwv assert "the page says Vary: Accept" grep -qix 'vary: accept' "$EVIDENCE/landing.headers"
hwv assert "the page is text/html" grep -qix 'content-type: text/html; charset=utf-8' "$EVIDENCE/landing.headers"
hwv assert "the page's CSP admits nothing but its own hashed scripts and styles" \
  grep -qiE "^content-security-policy: default-src 'none'; script-src( 'sha256-[A-Za-z0-9+/=]+')+; style-src( 'sha256-[A-Za-z0-9+/=]+')+; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'$" "$EVIDENCE/landing.headers"
hwv assert "the page is nosniff" grep -qix 'x-content-type-options: nosniff' "$EVIDENCE/landing.headers"
hwv assert "the page sends no referrer" grep -qix 'referrer-policy: no-referrer' "$EVIDENCE/landing.headers"
hwv assert "the page is no-cache, no-transform" grep -qix 'cache-control: no-cache, no-transform' "$EVIDENCE/landing.headers"
hwv assert "/llms.txt says no Vary" bash -c '! curl -fsS -o /dev/null -D - -H "Accept: $2" "$1/llms.txt" | grep -qi "^vary:"' _ "$URL" "$BROWSER"

hwv note "browser: the page renders in light and dark, on desktop and phone, with no outside request and no error"
if ! node "$SCRIPTS/shots.mjs" --probe > /dev/null 2>&1; then
  echo "landing: no Chromium found; set HWV_CHROME to check the page in a browser" >&2
  hwv note "browser: SKIPPED, no Chromium"
else
  hwv assert "shots.mjs saves 4 screenshots with no outside request or error (screens.log)" \
    bash -c 'node "$1" "$2" "$3/screens" landing=/ > "$3/screens.log" 2>&1' _ "$SCRIPTS/shots.mjs" "$URL" "$EVIDENCE"
  hwv assert "the shots log names 4 files and no problem" grep -qx '4 screenshots, 0 problems' "$EVIDENCE/screens.log"
fi

hwv verdict
