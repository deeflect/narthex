import type { APIRoute } from "astro";
import { Failure } from "../../../worker/analytics";
import { known } from "../../../worker/data";
import { hostname, icon } from "../../../worker/pages";

// A site without an icon leaves a gap, never a broken picture.
const blank = '<svg xmlns="http://www.w3.org/2000/svg"/>';

/** A site's own icon, kept for a day. */
export const GET: APIRoute = async ({ url, locals }) => {
  const raw = url.searchParams.get("host");
  const host = known(raw);
  if (!host) {
    // A retired or not-yet-deployed host still shown in stats gets a gap, without fetching it.
    if (hostname(raw)) return new Response(blank, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "private, max-age=300" } });
    return new Response(null, { status: 404 });
  }
  const cache = (caches as unknown as { default: Cache }).default;
  const key = new Request(`${url.origin}/api/icon?host=${host}`);
  const hit = await cache.match(key);
  if (hit) {
    // Only the saved copy is public.
    const res = new Response(hit.body, hit);
    res.headers.set("Cache-Control", "private, max-age=86400");
    return res;
  }
  let sure = true;
  const found = await icon(host).catch((err: unknown) => {
    // Only a site that surely has no icon is remembered. One that is down gets asked again.
    sure = err instanceof Failure && err.code === "not_found";
    return new Response(blank, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": `private, max-age=${sure ? 86400 : 60}` } });
  });
  if (!sure) return found;
  const copy = new Response(found.clone().body, found);
  copy.headers.set("Cache-Control", `public, max-age=86400`);
  locals.cfContext.waitUntil(cache.put(key, copy));
  return found;
};
