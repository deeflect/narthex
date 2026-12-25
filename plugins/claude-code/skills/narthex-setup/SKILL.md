---
name: narthex-setup
description: Deploy Narthex on Cloudflare Workers and connect a domain for live Accept: text/markdown negotiation, edge BM25 search, /.well-known/mcp, NLWeb /.well-known/ask, /.well-known/poppy.json, and 404 recovery ($0/zone, no Rust required).
---

# Narthex Setup

Prebuilt `src/wasm/html2md_wasm.wasm` is bundled in `deeflect/narthex`. Do not install Rust unless modifying `crates/html2md-wasm`.

## Steps

1. Clone and install (Node 22.19+):
   ```sh
   git clone https://github.com/deeflect/narthex
   cd narthex
   npm ci
   ```
2. Copy `wrangler.example.jsonc` and register the domain:
   ```sh
   cp wrangler.example.jsonc wrangler.jsonc
   npm run init -- --domain <domain> --name "<Site Name>" --zone-route
   ```
   Omit `--zone-route` if connecting an existing Cloudflare Worker via Service Binding (`client/agent-edge.ts` + `AGENT_EDGE` binding). Pass `--auto-llms` if the site has no `/llms.txt`.
3. Verify locally:
   ```sh
   npm test
   ```
4. Deploy to Cloudflare Workers (`$0/zone`):
   ```sh
   npx wrangler deploy
   ```
5. Verify live endpoints and agent-readiness score:
   ```sh
   npm run verify:fleet -- --domains <domain> --scan
   ```
