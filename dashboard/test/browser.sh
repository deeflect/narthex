#!/bin/sh
# Builds the app against made-up visits and runs both browser tests on it: CHROME=<path> npm run test:browser
# Signs everyone out of the local copy. Leaves no build behind that could be deployed by mistake.
set -eu
cd "$(dirname "$0")/.."
export ANALYTICS_URL=http://localhost:4558 ANALYTICS=http://localhost:4558 BASE=http://localhost:4577
for port in 4558 4577; do ! nc -z localhost $port 2>/dev/null || { echo "Port $port is taken" >&2; exit 1; }; done
PORT=4558 node test/analytics.mjs & fake=$!
app=
stop() { kill $fake $app 2>/dev/null || true; rm -rf .cloudflare/output; }
trap stop EXIT
npx astro build >/dev/null
for test in sign-in pages; do
  rm -rf .cloudflare/state
  CODE=$(node scripts/setup.mjs --local | sed -n 's/Setup code: //p'); export CODE
  node node_modules/astro/bin/astro.mjs preview --port 4577 --ignore-lock >/dev/null & app=$!
  until curl -so /dev/null $BASE/sign-in; do kill -0 $app; sleep .3; done
  node "test/$test.mjs"
  kill $app 2>/dev/null || true; wait $app 2>/dev/null || true; app=
done
