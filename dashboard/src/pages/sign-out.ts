import type { APIRoute } from "astro";
import { cookie, owner } from "../../worker/owner";

export const POST: APIRoute = async ({ locals }) => {
  await owner().logout(locals.token);
  return new Response(null, { status: 303, headers: { Location: "/sign-in", "Set-Cookie": cookie("") } });
};
