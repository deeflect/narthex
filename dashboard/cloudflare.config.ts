import { bindings, defineConfig, exports } from "cf/config";

/** Yours alone: your Cloudflare account, and an address on a domain in it. */
const account = "YOUR_CLOUDFLARE_ACCOUNT_ID";
// A passkey belongs to one address. Pick the final one before you create the first passkey.
const address = "narthex.example.com";

export default defineConfig({
  accountId: account,
  worker: {
    name: "narthex-dashboard",
    entrypoint: "./worker/index.ts",
    compatibilityDate: "2026-12-01",
    // Fetch your own sites through their front door, so the edge Worker answers.
    compatibilityFlags: ["global_fetch_strictly_public"],
    domains: [address],
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true },
    exports: { Auth: exports.durableObject({ storage: "sqlite" }) },
    env: {
      CF_ACCOUNT_ID: bindings.text(account),
      // Per address. Signed-out callers could otherwise flood out the challenge a sign-in is waiting on.
      AUTH_LIMIT: bindings.rateLimit({ namespace: "4101", simple: { limit: 30, period: 60 } }),
      // The dataset the edge Worker writes to.
      DATASET: bindings.text("agent_edge_events"),
      // Optional: "<date> <agent> <agent>" for agents that began to be counted later than the rest.
      AGENTS_ADDED: bindings.text(""),
      // Account Analytics, read only.
      CF_API_TOKEN: bindings.secret(),
      // Written by `npm run setup-code`.
      SETUP_CODE: bindings.secret(),
    },
  },
});
