import { defineMiddleware } from "astro:middleware";
import { owner, readToken } from "../worker/owner";

const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
const headers = {
  "Cache-Control": "no-store",
  "Strict-Transport-Security": "max-age=31536000",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex",
};
/** The only addresses that answer without a session. */
const open = (path: string) => path === "/sign-in" || path.startsWith("/api/auth/");

/** Every page and call passes here first: same origin for writes, a live session for everything else. */
export const onRequest = defineMiddleware(async ({ request, locals, routePattern, redirect }, next) => {
  const url = new URL(request.url);
  const write = request.method !== "GET" && request.method !== "HEAD";
  if (write && request.headers.get("Origin") !== url.origin) return new Response(null, { status: 403 });
  const token = readToken(request);
  locals.session = await owner().state(token);
  locals.token = locals.session === "in" ? token : null;
  // The route decides, not the typed address, so no spelling of a path gets around it.
  if (locals.session !== "in" && !open(routePattern)) return redirect("/sign-in", 303);
  if (locals.session === "in" && routePattern === "/sign-in") return redirect("/", 303);
  const answer = await next();
  const response = new Response(answer.body, answer);
  for (const [name, value] of Object.entries(headers)) if (!response.headers.has(name)) response.headers.set(name, value);
  if (!import.meta.env.DEV && !response.headers.has("Content-Security-Policy")) response.headers.set("Content-Security-Policy", policy);
  return response;
});
