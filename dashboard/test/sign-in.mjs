// Real passkeys in a real browser: BASE=http://localhost:4321 CODE=<setup code> CHROME=<path> node test/sign-in.mjs
// Needs a fresh `.cloudflare/state` and a new `node scripts/setup.mjs --local`.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const base = process.env.BASE ?? "http://localhost:4321";
const browser = await chromium.launch({ executablePath: process.env.CHROME });
const device = async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const options = {
    protocol: "ctap2",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
    automaticPresenceSimulation: true,
  };
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options });
  return {
    context,
    page,
    keys: async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials,
    clear: () => cdp.send("WebAuthn.clearCredentials", { authenticatorId }),
  };
};
const status = (path, init) => fetch(base + path, { redirect: "manual", ...init }).then((r) => [r.status, r.headers.get("location")]);
const json = (headers = {}) => ({ method: "POST", body: "{}", headers: { "Content-Type": "application/json", ...headers } });
try {
  // Signed out, nothing answers.
  for (const path of [
    "/",
    "/sites",
    "/sites/new",
    "/agents",
    "/settings",
    "/api/icon?host=example.com",
    "/nope",
    "//settings",
    "/%73ettings",
    "/sign-in/../settings",
  ])
    assert.deepEqual(await status(path), [303, "/sign-in"], path);
  assert.equal((await status("/api/auth/login-options", json({ Origin: "https://evil.example" })))[0], 403);
  assert.equal((await status("/api/auth/login-options", json()))[0], 403);
  assert.equal((await status("/sign-out", { method: "POST", headers: { Origin: "https://evil.example" } }))[0], 403);
  assert.equal((await status("/api/auth/register-options", json({ Origin: base })))[0], 401);

  const one = await device();
  await one.page.goto(base + "/");
  await one.page.getByRole("heading", { name: "Set up Narthex" }).waitFor();
  await one.page.fill('[name="code"]', "WRONGCODE234");
  await one.page.click('button[type="submit"]');
  await one.page.getByText("That code doesn’t work").waitFor();
  await one.page.fill('[name="code"]', process.env.CODE);
  await one.page.click('button[type="submit"]');
  await one.page.waitForURL(base + "/");
  const [cookie] = await one.context.cookies();
  assert.ok(cookie.httpOnly && cookie.secure && cookie.sameSite === "Lax" && cookie.name === "__Host-narthex");
  assert.equal((await one.keys()).length, 1);
  assert.equal((await status("/", { headers: { Cookie: `${cookie.name}=${cookie.value}` } }))[0], 200);

  // The code opened the door once.
  const two = await device();
  await two.page.goto(base + "/sign-in?lost");
  await two.page.fill('[name="code"]', process.env.CODE);
  await two.page.click('button[type="submit"]');
  await two.page.getByText("That code doesn’t work").waitFor();

  // Signing out ends the session on the server, not only here.
  await one.page.evaluate(() => fetch("/sign-out", { method: "POST" }));
  assert.deepEqual(await status("/", { headers: { Cookie: `${cookie.name}=${cookie.value}` } }), [303, "/sign-in"]);
  await one.page.goto(base + "/sign-in");
  await one.page.getByRole("button", { name: "Use passkey" }).click();
  await one.page.waitForURL(base + "/");
  console.log("sign-in: ok");

  // Last, because it uses up this minute: a flood is refused before it reaches the passkeys.
  const flood = await Promise.all(Array.from({ length: 60 }, () => status("/api/auth/login-options", json({ Origin: base }))));
  assert.ok(flood.some(([code]) => code === 429), "flood");
} finally {
  await browser.close();
}
