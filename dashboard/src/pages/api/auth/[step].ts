import { env } from "cloudflare:workers";
import type { APIRoute } from "astro";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { limitedText } from "../../../../../client/agent-edge.ts";
import type { ErrorCode } from "../../../lib/api";
import { cookie, owner, visitor } from "../../../../worker/owner";

const reply = (data: unknown, status = 200, headers?: HeadersInit) => Response.json(data, { status, headers });
const refuse = (error: ErrorCode) => reply({ error }, error === "failed" || error === "bad_request" ? 400 : 401);
const enter = (r: { token: string } | { error: ErrorCode }) =>
  "error" in r ? refuse(r.error) : reply({ state: "in" }, 200, { "Set-Cookie": cookie(r.token) });

async function read(request: Request) {
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) return null;
  try {
    const raw = await limitedText(request, 65_536);
    if (raw === null) return null;
    const data: unknown = JSON.parse(raw || "{}");
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
/** Passkeys, JSON in and out. The browser half is `scripts/passkey.ts`. */
export const POST: APIRoute = async ({ params, request, locals }) => {
  const { AUTH_LIMIT } = env as unknown as { AUTH_LIMIT: RateLimit };
  if (!(await AUTH_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "" })).success)
    return reply({ error: "failed" }, 429, { "Retry-After": "60" });
  const data = await read(request);
  if (!data) return refuse("bad_request");
  const auth = owner();
  const site = visitor(request);
  const signed = data.response && typeof data.response === "object" ? data.response : null;
  switch (params.step) {
    case "login-options":
      return reply(await auth.loginOptions(site));
    case "login":
      return signed ? enter(await auth.login(signed as AuthenticationResponseJSON, site)) : refuse("bad_request");
    case "register-options": {
      const options = await auth.registerOptions(locals.token, data.code, site);
      return "error" in options ? refuse(options.error) : reply(options);
    }
    case "register":
      return signed ? enter(await auth.register(locals.token, signed as RegistrationResponseJSON, data.name, site)) : refuse("bad_request");
  }
  return reply({ error: "not_found" }, 404);
};
