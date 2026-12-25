---
name: narthex-setup
description: Deploy Narthex on Cloudflare Workers and connect a domain for live Accept: text/markdown negotiation, edge BM25 search, /.well-known/mcp, NLWeb /.well-known/ask, /.well-known/poppy.json, and 404 recovery ($0/zone, no Rust required).
---

# Narthex Setup

Prebuilt `src/wasm/html2md_wasm.wasm` is bundled in `deeflect/narthex`. Skip Rust unless editing `crates/html2md-wasm`.

1. `git clone https://github.com/deeflect/narthex && cd narthex && npm ci`
2. `cp wrangler.example.jsonc wrangler.jsonc && npm run init -- --domain <domain> --name "<Site Name>" --zone-route` (omit `--zone-route` for Service Binding via `client/agent-edge.ts`; add `--auto-llms` if the site lacks `/llms.txt`).
3. `npm test`
4. `npx wrangler deploy`
5. `npm run verify:fleet -- --domains <domain> --scan`
