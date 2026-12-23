import type { APIRoute } from "astro";
import { known } from "../../../worker/data";
import { icon } from "../../../worker/pages";

// A site without an icon leaves a gap, never a broken picture.
const blank = '<svg xmlns="http://www.w3.org/2000/svg"/>';

/** A site's own icon, kept for a day. */
export const GET: APIRoute = async ({ url, locals }) => {
  const host = known(url.searchParams.get("host"));
  if (!host) return new Response(null, { status: 404 });
  const cache = (caches as unknown as { default: Cache }).default;
  const key = new Request(`${url.origin}/api/icon?host=${host}`);
  const hit = await cache.match(key);
  if (hit) return new Response(hit.body, hit);
  const found = await icon(host).catch(() => new Response(blank, { headers: { "Content-Type": "image/svg+xml" } }));
  const copy = new Response(found.clone().body, found);
  copy.headers.set("Cache-Control", `public, max-age=86400`);
  locals.cfContext.waitUntil(cache.put(key, copy));
  return found;
};
