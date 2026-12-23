import { exports } from "cloudflare:workers";
import type { Auth, Site } from "./auth.ts";
import { sessionDays } from "./auth.ts";

/** The one instance that knows the passkeys and sessions. */
export const owner = () => {
  const auth = (exports as unknown as { Auth: DurableObjectNamespace<Auth> }).Auth;
  return auth.get(auth.idFromName("owner"));
};

const name = "__Host-narthex";
export function readToken(request: Request) {
  const found = (request.headers.get("Cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(name + "="));
  const token = found?.slice(name.length + 1);
  return token && /^[0-9a-f]{64}$/.test(token) ? token : null;
}
/** An empty token signs this browser out. */
export const cookie = (token: string) => `${name}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${token ? sessionDays * 86400 : 0}`;

/** The browser and device a passkey or session is named after. */
export function visitor(request: Request): Site {
  const url = new URL(request.url);
  const ua = request.headers.get("User-Agent") ?? "";
  const first = (list: [RegExp, string][], other: string) => list.find(([re]) => re.test(ua))?.[1] ?? other;
  const browser = first(
    [
      [/Edg\//, "Edge"],
      [/Firefox|FxiOS/, "Firefox"],
      [/Chrome|CriOS/, "Chrome"],
      [/Safari/, "Safari"],
    ],
    "Browser",
  );
  const device = first(
    [
      [/iPhone/, "iPhone"],
      [/iPad/, "iPad"],
      [/Android/, "Android"],
      [/Mac OS X/, "Mac"],
      [/Windows/, "Windows"],
      [/Linux|CrOS/, "Linux"],
    ],
    "this device",
  );
  return { host: url.hostname, origin: url.origin, name: `${browser} on ${device}`, device: /iPhone|Android.*Mobile/.test(ua) ? "phone" : "laptop" };
}
