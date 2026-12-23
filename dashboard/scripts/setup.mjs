#!/usr/bin/env node
// npm run setup       first deploy: makes the Cloudflare token and the code for your first passkey
// npm run setup-code  a new code, when every passkey is lost
// npm run token       a new Cloudflare token
// Secrets go to Cloudflare in a private file that is deleted again. Only the code's hash is sent.
import { spawnSync } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const only = process.argv[2];
// A local test build must never reach Cloudflare.
const { ANALYTICS_URL: _, ...env } = process.env;
const cf = (args, options) => spawnSync("npx", ["cf", ...args], { cwd: root, env, encoding: "utf8", ...options });

function makeCode() {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const code = Array.from({ length: 12 }, () => letters[randomInt(letters.length)]).join("");
  return { code: code.match(/.{4}/g).join("-"), secret: createHash("sha256").update(code).digest("hex") + "." + (Date.now() + 60 * 60_000) };
}
/** Reads Account Analytics on this one account and nothing else. */
async function makeToken() {
  const cfg = readFileSync(join(root, "cloudflare.config.ts"), "utf8");
  const account = cfg.match(/const account = "([0-9a-f]{32})"/)?.[1];
  if (!account) throw new Error("Put your 32-character Cloudflare account ID in cloudflare.config.ts first");
  const address = cfg.match(/const address = "([^"]+)"/)?.[1];
  if (!address || address === "narthex.example.com") throw new Error("Put your own dashboard domain in cloudflare.config.ts first");
  const policies = [
    { effect: "allow", resources: { [`com.cloudflare.api.account.${account}`]: "*" }, permission_groups: [{ id: "b89a480218d04ceb98b4fe57ca29dc1f" }] },
  ];
  const made = cf(["user", "tokens", "create", "--name", "Narthex dashboard, read only", "--policies", JSON.stringify(policies)]);
  try {
    const { value } = JSON.parse(made.stdout);
    if (value) return value;
  } catch {
    /* This login may not make tokens. Ask for one. */
  }
  console.log("Make a token that can read Account Analytics, then paste it here. It stays hidden.\nhttps://dash.cloudflare.com/profile/api-tokens");
  const ask = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  ask._writeToOutput = () => {};
  const value = (await ask.question("")).trim();
  ask.close();
  if (!value) throw new Error("No token");
  return value;
}

const made = only === "--token" ? null : makeCode();
if (only === "--local") {
  writeFileSync(join(root, ".dev.vars"), `CF_API_TOKEN=test\nSETUP_CODE=${made.secret}\n`);
} else if (only === "--code") {
  // The hash is useless without the code, so it may pass on the command line. No build needed.
  const run = cf(["workers", "secrets", "update", "SETUP_CODE", "--worker", "narthex-dashboard", "--type", "secret_text", "--text", made.secret]);
  if (run.status !== 0) {
    console.error(run.stderr || run.stdout);
    process.exitCode = 1;
  }
} else {
  const secrets = { ...(made && { SETUP_CODE: made.secret }), CF_API_TOKEN: await makeToken() };
  const dir = mkdtempSync(join(tmpdir(), "narthex-"));
  try {
    writeFileSync(join(dir, "secrets.json"), JSON.stringify(secrets), { mode: 0o600 });
    const run = cf(["deploy", "--secrets-file", join(dir, "secrets.json")], { stdio: "inherit" });
    if (run.status !== 0) process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true });
  }
}
if (made && !process.exitCode) console.log(`\nSetup code: ${made.code}\nWorks once, for the next hour.`);
