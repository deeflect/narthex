import cloudflare from "@astrojs/cloudflare";
import { defineConfig, passthroughImageService } from "astro/config";

export default defineConfig({
  output: "server",
  adapter: cloudflare({ imageService: "passthrough" }),
  image: { service: passthroughImageService() },
  session: false,
  devToolbar: { enabled: false },
  // Everything is a file, so the page policy can refuse inline scripts and styles.
  build: { inlineStylesheets: "never" },
  vite: { build: { assetsInlineLimit: 0 } },
});
