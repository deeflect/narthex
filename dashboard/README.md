# Narthex dashboard

Shows which AI agents visit your sites, read from the Analytics Engine dataset the edge Worker writes. An Astro app on one Cloudflare Worker. Sign-in is by passkey, kept in a Durable Object.

Needs Node `>=22.23.4`. Run `npm ci` here and in the folder above, whose code it shares.

## Set up

1. In `cloudflare.config.ts`, set `account`, `address` and, if yours differ, `DATASET` and `AGENTS_ADDED`. A passkey only works on the address it was made on, so pick the final one first.
2. `npx cf auth login`
3. `npm run setup` makes the Cloudflare token, deploys, and prints a setup code that works once, for an hour.
4. Open the address and add your first passkey with the code.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Runs it locally |
| `npm run setup` | First deploy: token, setup code, Worker |
| `npm run deploy` | Deploys the code and keeps the secrets |
| `npm run setup-code` | A new setup code, when every passkey is lost |
| `npm run token` | A new Cloudflare token, then a deploy |
| `npm test` | Types, lint, format and unit tests |
| `CHROME=<path> npm run test:browser` | Builds against made-up visits and drives a real browser. Uses ports 4558 and 4577 and clears the local sign-ins |

## Settings

| Name | Where | What it is |
| --- | --- | --- |
| `CF_API_TOKEN` | Secret | Reads Account Analytics, nothing else. Written by `setup` and `token` |
| `SETUP_CODE` | Secret | `<sha256 of the code>.<expiry in ms>`. Written by `setup` and `setup-code` |
| `DATASET` | `cloudflare.config.ts` | The Analytics Engine dataset. Letters, digits and `_` only |
| `AGENTS_ADDED` | `cloudflare.config.ts` | `<date> <agent> <agent>` (separate multiple rollouts with `;`): agents counted later than the rest, so they do not look like a rise. `sig:*` matches every name that starts with `sig:` |
| `ANALYTICS_URL` | Shell or `.env`, at build time | Points local work at `node test/analytics.mjs`. Never set it for a deploy |
| `CHROME` | Shell | The browser `test:browser` starts |

`node scripts/setup.mjs --local` writes a test token and a setup code to `.dev.vars` for local work.
