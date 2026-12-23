import { handle } from "@astrojs/cloudflare/handler";

export { Auth } from "./auth.ts";
export default { fetch: handle };
