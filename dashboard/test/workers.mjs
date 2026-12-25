// Lets node:test import the Worker's own files: stands in for what only workerd and Vite provide.
import { registerHooks } from "node:module";

/** What `env` from "cloudflare:workers" holds. Set it before the import. */
export const env = (globalThis.__env = { CF_ACCOUNT_ID: "acc", CF_API_TOKEN: "t", DATASET: "events" });
globalThis.__exports = {};
globalThis.HTMLRewriter = class {
  #handlers = [];
  on(_selector, handler) {
    this.#handlers.push(handler);
    return this;
  }
  transform(res) {
    const handlers = this.#handlers;
    return {
      async arrayBuffer() {
        const text = await res.text();
        for (const [tag] of text.matchAll(/<link\b[^>]*>/gi)) {
          const attrs = new Map();
          for (const [, k, v1, v2] of tag.matchAll(/([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) attrs.set(k.toLowerCase(), v1 ?? v2 ?? "");
          const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/);
          if (!rel.includes("icon") && !rel.includes("apple-touch-icon")) continue;
          const el = { getAttribute: (name) => attrs.get(name.toLowerCase()) ?? null };
          for (const h of handlers) h.element?.(el);
        }
        return new ArrayBuffer(0);
      },
    };
  }
};
const workers = `export const env = globalThis.__env, exports = globalThis.__exports;
export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`;
const webauthn = `let n = 0;
const options = async () => ({ challenge: "c" + n++ });
export { options as generateAuthenticationOptions, options as generateRegistrationOptions };
export const verifyAuthenticationResponse = (o) => globalThis.__verify("in", o);
export const verifyRegistrationResponse = (o) => globalThis.__verify("new", o);`;
const swap = { "cloudflare:workers": workers, "@simplewebauthn/server": webauthn };

registerHooks({
  resolve(name, context, next) {
    if (swap[name]) return { url: "data:text/javascript," + encodeURIComponent(swap[name]), shortCircuit: true };
    return next(/^\.\.?\/.*\/\w+$/.test(name) ? name + ".ts" : name, context);
  },
  load(url, context, next) {
    const found = next(url, context);
    if (!url.endsWith("/worker/analytics.ts")) return found;
    return { ...found, source: String(found.source).replace("import.meta.env.ANALYTICS_URL", "undefined") };
  },
});

/** A response that knows whether its body was given up. */
export function body(text, init) {
  const seen = { cancelled: false };
  const stream = new ReadableStream(
    {
      pull(c) {
        c.enqueue(new TextEncoder().encode(text));
        c.close();
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return Object.assign(new Response(stream, init), { seen });
}
