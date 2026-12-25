# Architecture

Narthex is a multi-site edge gateway that converts HTML to Markdown, serves `.well-known/*` discovery and BM25 search, and logs AI crawler/referral telemetry across four runtimes.

## Runtimes

1. **Edge Worker (`src/`)** — Cloudflare Worker (`src/index.ts`, `WorkerEntrypoint`) deployed once for a fleet via Zone Routes or Service Binding RPC.
   - `sites.ts` — per-domain registry (`hosts`, `overrides`, `siteFor`).
   - `accept.ts` — RFC 9110 `Accept` content negotiation (`text/markdown` vs `text/html`).
   - `cache.ts` — bounded per-isolate LRU cache (pages/corpora pool + separate search pool).
   - `discovery.ts` — `robots.txt` (`Content-Signal`), `Link` headers, `/agents.md`, `/.well-known/*` manifests, and WebMCP (`webmcp.txt`).
   - `mcp.ts` — edge Streamable HTTP MCP (`/.well-known/mcp`) and NLWeb Q&A (`/.well-known/ask`).
   - `entities.ts` — isolated opt-in `entityGroup` JSON-LD `sameAs` injection.
   - `sitemap.ts`, `indexnow.ts` — hourly cron sitemap diffing and anti-spam IndexNow submission. `scheduled()` does nothing without the `INDEXNOW_STATE` binding.
   - `telemetry.ts` — crawler/bot family classification (`botFamily`, `sigAgentHost`) and Analytics Engine event emission.
   - `src/wasm/engine.ts`, `src/wasm/html2md_wasm.wasm` — JS wrapper and prebuilt ~134 KB WASM module.
2. **Shared Client (`client/`)** — `client/agent-edge.ts` (plus `.js`/`.d.ts`) dropped into external Cloudflare Workers (`withAgentEdge`) for 0 ms in-process `AGENT_EDGE` Service Binding calls, and imported by `src/index.ts` for shared response/404 helpers.
3. **Rust/WASM (`crates/html2md-wasm/`)** — zero-dependency `cdylib`/`rlib` compiled to `wasm32-unknown-unknown` (`scripts/build-wasm.mjs` enforces `<150 KB`):
   - `parser.rs` (HTML tokenizer), `markdown.rs` (GFM conversion + frontmatter + token count), `search.rs` (BM25 over `llms-full.txt`/`llms.txt`), `lib.rs` (WASM ABI).
4. **Dashboard (`dashboard/`)** — Astro SSR app + Cloudflare Worker (`dashboard/cloudflare.config.ts`, `dashboard/worker/index.ts`, `dashboard/src/`). WebAuthn passkey login backed by a SQLite Durable Object, querying Cloudflare Analytics Engine SQL read-only.

## Bindings

| Runtime | Binding | Type | Purpose |
| --- | --- | --- | --- |
| Edge Worker | `AGENT_TELEMETRY` | Analytics Engine (optional) | AI crawler, search, MCP, referral, and byte-savings events |
| Edge Worker | `INDEXNOW_STATE` | KV Namespace | Daily sitemap baseline and per-URL 24h cooldown state (required for cron) |
| External Worker | `AGENT_EDGE` | Service Binding | In-process RPC to the Edge Worker via `client/agent-edge.ts` |
| Dashboard | `Auth` | Durable Object (SQLite) | Passkey credentials, challenges, and sessions |
| Dashboard | `AUTH_LIMIT` | Rate Limit | Per-address throttling on auth routes |
| Dashboard | `CF_API_TOKEN`, `SETUP_CODE` | Secrets | Read-only Account Analytics SQL token and initial passkey bootstrap |
| Dashboard | `CF_ACCOUNT_ID`, `DATASET`, `AGENTS_ADDED` | Text vars | Target account, Analytics Engine dataset, and agent rollout cutoff |

## Data Flow

```text
Request (Zone Route or Service Binding)
  -> protected-path bypass (api/admin/auth/account/app + site.privatePaths)
  -> /.well-known/* | /robots.txt | /agents.md | /llms.txt  --> discovery / mcp / BM25 search
  -> Accept: text/markdown or *.md twin
       -> upstream fetch (Accept normalized to text/html so CDN never caches MD for browsers)
       -> WASM HTML->GFM + isolate LRU cache (keyed by URL + ETag)
       -> response (Vary: Accept, X-Markdown-Tokens, X-Markdown-Reduction, X-Robots-Tag: noindex on .md)
       -> 404 on markdown/twin --> top-5 BM25 recovery suggestions
  -> ctx.waitUntil(emit) --> Analytics Engine --> Dashboard / scripts/stats.mjs / scripts/fingerprints.mjs

Cron (15 * * * *) --> fetch sitemaps --> diff against INDEXNOW_STATE KV --> IndexNow API
```

## Key Invariants

- Upstream `Accept` is always rewritten to `text/html` before origin fetch so shared caches never serve Markdown to browsers.
- Protected path segments (`api`, `admin`, `auth`, `account`, `app`) and `site.privatePaths` bypass conversion and discovery.
- `entityGroup` JSON-LD `sameAs` links only domains in the same explicit group.
- `src/wasm/html2md_wasm.wasm` is committed prebuilt (`<150 KB`) so deployment requires no Rust toolchain.
