// End-to-end browser tests for every dashboard page, state, interaction, streaming, and responsive layout.
// BASE=http://localhost:4610 ANALYTICS=http://localhost:4611 CODE=<setup code> CHROME=<path> [SCREENSHOTS=<dir>] node test/pages.mjs
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const base = process.env.BASE ?? "http://localhost:4610";
const analytics = process.env.ANALYTICS ?? "http://localhost:4611";
const shotDir = process.env.SCREENSHOTS ?? "";
if (shotDir) mkdirSync(shotDir, { recursive: true });

const setMode = async (mode) => {
  const res = await fetch(`${analytics}/_mode`, { method: "POST", body: mode });
  assert.equal(res.status, 200, `failed to set analytics mode=${mode}`);
};

const authOpts = {
  protocol: "ctap2",
  transport: "internal",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
};

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const errors = [];
let allow404 = false;

const makeDevice = async (viewport = { width: 1440, height: 900 }) => {
  const context = await browser.newContext({ viewport });
  await context.addInitScript(() => {
    window.__csp = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__csp.push(`${e.violatedDirective}: ${e.blockedURI}`);
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (err) => errors.push(`pageerror (${page.url()}): ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (allow404 && text.includes("status of 404")) return;
    if ((msg.location()?.url ?? "").includes("/api/icon") && text.includes("status of 404")) return;
    errors.push(`console.error (${page.url()}): ${text}`);
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  let { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: authOpts });
  return {
    context,
    page,
    cdp,
    get id() {
      return authenticatorId;
    },
    keys: async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials,
    swapAuthenticator: async () => {
      await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
      ({ authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: authOpts }));
    },
    checkCsp: async (label) => {
      const csp = await page.evaluate(() => window.__csp ?? []);
      assert.deepEqual(csp, [], `CSP violations on ${label}: ${csp.join("; ")}`);
    },
  };
};

const checkOverflow = async (page, label) => {
  const { scroll, inner } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  assert.ok(scroll <= inner, `horizontal overflow on ${label} (${inner}px): scrollWidth=${scroll}`);
};

const cookieHeader = async (context) => (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");

const snap = async (page, name) => {
  if (!shotDir) return;
  await page.waitForTimeout(300);
  for (const [w, h, tag] of [
    [1440, 900, "1440"],
    [390, 844, "390"],
  ]) {
    await page.setViewportSize({ width: w, height: h });
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(80);
      await page.screenshot({ path: join(shotDir, `${name}-${tag}-${scheme}.png`), fullPage: true });
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 900 });
};

try {
  // 1. Sign in on first device.
  await setMode("ok");
  const one = await makeDevice();
  await one.page.goto(base + "/");
  await one.page.getByRole("heading", { name: "Set up Narthex" }).waitFor();
  await one.page.fill('[name="code"]', process.env.CODE);
  await one.page.click('button[type="submit"]');
  await one.page.waitForURL(base + "/");
  const [cred1] = await one.keys();
  assert.ok(cred1, "expected first passkey credential");

  // 2. Test 401 (token_refused) across Overview, Sites, Agents, Site, Settings.
  await setMode("401");
  for (const path of ["/?period=30d", "/sites?period=30d", "/agents?period=30d", "/sites/example.com?period=30d"]) {
    await one.page.goto(base + path);
    await one.page.getByRole("heading", { name: "Can’t read your visits" }).waitFor();
    await one.page.getByText("npm run token").waitFor();
    await one.checkCsp(`401-${path}`);
  }
  await one.page.goto(base + "/settings");
  await one.page.getByText("Refused by Cloudflare").waitFor();
  await one.page.getByText("npm run token").waitFor();
  await one.checkCsp("settings-401");

  // 3. Test 500 (stats_down) across Overview, Sites, Agents, Site.
  await setMode("500");
  for (const [path, heading] of [
    ["/?period=30d", "Last 30 days"],
    ["/sites?period=30d", "Sites"],
    ["/agents?period=30d", "Agents"],
    ["/sites/example.com?period=30d", "example.com"],
  ]) {
    await one.page.goto(base + path);
    await one.page.getByRole("heading", { name: heading }).waitFor();
    await one.page.getByText("Couldn’t load this chart").waitFor();
    assert.equal(await one.page.getByRole("link", { name: "Try again" }).getAttribute("href"), path);
    assert.ok(!/Error:|at \w+ \(/i.test(await one.page.locator("body").innerText()), `stack trace on ${path}`);
    await one.checkCsp(`500-${path}`);
  }

  // 4. Test Overview streaming with slow (1.5s) analytics.
  await setMode("slow");
  const cookie = await cookieHeader(one.context);
  {
    const t0 = Date.now();
    const res = await fetch(`${base}/?period=24h`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let earlyHtml = "",
      fullHtml = "",
      loadingAt = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      fullHtml += decoder.decode(value, { stream: true });
      if (!loadingAt && fullHtml.includes('class="loading"')) {
        loadingAt = Date.now() - t0;
        earlyHtml = fullHtml;
      }
    }
    const totalMs = Date.now() - t0;
    assert.ok(loadingAt > 0 && loadingAt < 800, `Loading chunk too slow (${loadingAt}ms)`);
    assert.ok(totalMs >= 1300, `full response too fast (${totalMs}ms)`);
    assert.ok(!earlyHtml.includes('class="ready"') && fullHtml.includes('class="ready"'));
  }
  {
    await one.page.goto(base + "/?period=30d", { waitUntil: "commit" });
    await one.page.locator(".loading").waitFor({ state: "attached" });
    await one.page.waitForTimeout(350);
    assert.equal(await one.page.locator(".loading").isVisible(), true, "Loading visible after 200ms");
    await one.page.locator(".ready").waitFor({ state: "visible" });
    await one.page.locator(".loading").waitFor({ state: "hidden" });
    await one.page.getByRole("heading", { name: "Last 30 days" }).waitFor();
    await one.checkCsp("overview-stream");
  }
  {
    const res = await fetch(`${base}/?period=24h`, { headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" } });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(!html.includes('class="loading"'), "same-origin must not emit .loading");
  }

  // 5. Normal mode: all pages, periods, interactions, and screenshots.
  await setMode("ok");
  for (const [q, title, hasHeat] of [
    ["", "Last 7 days", true],
    ["?period=24h", "Last 24 hours", false],
    ["?period=30d", "Last 30 days", true],
  ]) {
    await one.page.goto(base + "/" + q);
    await one.page.getByRole("heading", { name: title }).waitFor();
    assert.equal(await one.page.locator("h2", { hasText: "Busiest hours" }).count(), hasHeat ? 1 : 0);
    await one.checkCsp(`overview-${q || "7d"}`);
  }
  await one.page.goto(base + "/");
  await snap(one.page, "overview");

  // Agent pick + unknown agent ignored.
  await one.page.locator('narthex-door a[href*="agent=OpenAI"]').first().click();
  await one.page.waitForURL(`${base}/?agent=OpenAI`);
  await one.page.getByRole("heading", { name: /visits from OpenAI/ }).waitFor();
  await one.page.getByRole("link", { name: "Show all agents" }).waitFor();
  assert.equal(await one.page.title(), "OpenAI · Narthex");
  await snap(one.page, "overview-agent");
  await one.checkCsp("overview-agent");

  await one.page.goto(base + "/?agent=NotARealAgent");
  await one.page.getByRole("heading", { name: "Last 7 days" }).waitFor();
  assert.ok(!(await one.page.locator("body").innerText()).includes("NotARealAgent"));

  // Site menu popover + filter + navigate.
  await one.page.getByRole("button", { name: /All \d+ sites/ }).click();
  const menuInput = one.page.locator('#site-menu input[type="text"]');
  await menuInput.waitFor({ state: "visible" });
  await menuInput.fill("zzzzz-no-match");
  await one.page.locator("#site-menu .none").waitFor({ state: "visible" });
  await menuInput.fill("example");
  await one.page.locator('#site-menu a[href="/sites/example.com"]').click();
  await one.page.waitForURL(base + "/sites/example.com");

  // Sites page: periods, sort, filter.
  for (const q of ["", "?period=24h", "?period=30d"]) {
    await one.page.goto(base + "/sites" + q);
    await one.page.getByRole("heading", { name: /\d+ sites/ }).waitFor();
    await one.checkCsp(`sites-${q || "7d"}`);
  }
  await one.page.goto(base + "/sites");
  await snap(one.page, "sites");
  assert.equal(await one.page.locator("tbody tr:not([hidden])").count(), 3);
  await one.page.getByRole("button", { name: "Site" }).click();
  assert.equal(await one.page.locator("tbody tr:not([hidden])").first().getAttribute("data-host"), "docs.example.com");
  await one.page.getByRole("button", { name: "Agent visits" }).click();
  assert.equal(await one.page.locator("tbody tr:not([hidden])").first().getAttribute("data-host"), "example.com");
  const findSite = one.page.locator('narthex-sites input[type="search"]');
  await findSite.fill("docs");
  assert.equal(await one.page.locator("tbody tr:not([hidden])").count(), 1);
  await findSite.fill("zzzzz-none");
  await one.page.locator("narthex-sites [data-none]").waitFor({ state: "visible" });
  await findSite.fill("");

  // Site detail: periods, readPage error handling, quiet site.
  for (const q of ["", "?period=24h", "?period=30d"]) {
    await one.page.goto(base + "/sites/example.com" + q);
    await one.page.getByRole("heading", { name: "example.com" }).waitFor();
    await one.checkCsp(`site-${q || "7d"}`);
  }
  await one.page.goto(base + "/sites/example.com");
  await snap(one.page, "site");
  await one.page.goto(base + "/sites/example.com?path=/this-path-does-not-exist-404");
  await one.page.getByRole("heading", { name: "example.com" }).waitFor();
  await one.page.locator(".message").waitFor({ state: "visible" });

  await one.page.goto(base + "/sites/minimal.example.com");
  await one.page.getByRole("heading", { name: "No agents came in this time" }).waitFor();
  await one.page.getByRole("link", { name: "Show 30 days" }).waitFor();
  await snap(one.page, "site-quiet");

  // Agents page across all periods.
  for (const q of ["", "?period=24h", "?period=30d"]) {
    await one.page.goto(base + "/agents" + q);
    await one.page.getByRole("heading", { name: /\d+ agents/ }).waitFor();
    await one.page.getByText("Answering someone").waitFor();
    await one.checkCsp(`agents-${q || "7d"}`);
  }
  await one.page.goto(base + "/agents");
  await snap(one.page, "agents");

  // Add a site: first state, bad domain, checked domain, host radio, connection check.
  await one.page.goto(base + "/sites/new");
  await one.page.getByRole("heading", { name: "Add a site" }).waitFor();
  assert.equal(await one.page.locator('[role="radiogroup"]').count(), 0);
  await one.page.fill('input[name="domain"]', "narthex");
  await one.page.getByRole("button", { name: "Check" }).click();
  await one.page.getByText("Not a domain").waitFor();
  await snap(one.page, "add-bad");

  await one.page.goto(base + "/sites/new?domain=example.com");
  await one.page.getByRole("heading", { name: "How is it hosted?" }).waitFor();
  await one.page.locator(".pages code", { hasText: "--zone-route" }).waitFor({ state: "visible" });
  await one.page.locator('input[name="host"][value="worker"]').check();
  await one.page.locator(".worker code", { hasText: "npm run init -- --domain example.com" }).waitFor({ state: "visible" });
  await snap(one.page, "add-checked");
  await one.page.getByRole("button", { name: "Check connection" }).click();
  await one.page.getByText("Not connected yet").waitFor();
  await one.checkCsp("add-connect");

  // 404 pages (unknown route + unknown site host).
  allow404 = true;
  for (const bad of ["/does-not-exist", "/sites/unknown-host.example"]) {
    const res = await one.page.goto(base + bad);
    assert.equal(res?.status(), 404, `expected 404 on ${bad}`);
    await one.page.getByRole("heading", { name: "Page not found" }).waitFor();
    assert.equal(await one.page.getByRole("link", { name: "Go to overview" }).getAttribute("href"), "/");
    await one.checkCsp(`404-${bad}`);
  }
  await snap(one.page, "404");
  allow404 = false;

  // Settings: untrusted query ignored, second session + sign out others, add/remove passkey, self-removal signs out.
  await one.page.goto(base + "/settings?done=INJECTED_TEXT&error=RAW_ERR");
  const settingsText = await one.page.locator("body").innerText();
  assert.ok(!settingsText.includes("INJECTED_TEXT") && !settingsText.includes("RAW_ERR"));

  await one.page.goto(base + "/settings");
  await one.page.getByRole("heading", { name: "Settings" }).waitFor();
  await one.page.getByText("Working").waitFor();
  const removeButtons = one.page.locator('button[aria-label^="Remove "]');
  assert.equal(await removeButtons.count(), 1);
  assert.equal(await removeButtons.first().isDisabled(), true);
  await one.checkCsp("settings");

  const two = await makeDevice();
  await two.cdp.send("WebAuthn.addCredential", { authenticatorId: two.id, credential: cred1 });
  await two.page.goto(base + "/sign-in");
  await two.page.getByRole("button", { name: "Use passkey" }).click();
  await two.page.waitForURL(base + "/");
  const twoCookie = await cookieHeader(two.context);

  await one.page.goto(base + "/settings");
  await one.page.getByRole("button", { name: "Sign out everywhere else" }).click();
  await one.page.locator("#sign-out-others").getByRole("button", { name: "Sign out" }).click();
  await one.page.waitForURL(base + "/settings?done=signed-out-others");
  await one.page.getByText("Signed out everywhere else").waitFor();
  const twoAfter = await fetch(base + "/", { redirect: "manual", headers: { Cookie: twoCookie } });
  assert.deepEqual([twoAfter.status, twoAfter.headers.get("location")], [303, "/sign-in"]);
  await two.context.close();

  await one.swapAuthenticator();
  await one.page.getByRole("button", { name: "Add passkey" }).click();
  await one.page.fill("#add-passkey-name", "Phone key");
  await one.page.getByRole("button", { name: "Create passkey" }).click();
  await one.page.waitForURL(base + "/settings?done=passkey-added");
  await one.page.getByText("Passkey added").waitFor();
  assert.equal(await removeButtons.count(), 2);
  assert.equal(await removeButtons.first().isDisabled(), false);
  await snap(one.page, "settings");

  await one.page.getByRole("button", { name: "Remove Phone key" }).click();
  await one.page.locator('dialog[open] button[value="remove-passkey"]').click();
  await one.page.waitForURL(base + "/settings?done=passkey-removed");
  await one.page.getByText("Passkey removed").waitFor();
  assert.equal(await removeButtons.count(), 1);
  assert.equal(await removeButtons.first().isDisabled(), true);

  // Removing the passkey behind this session signs out with 303 to /sign-in.
  await one.swapAuthenticator();
  await one.page.getByRole("button", { name: "Add passkey" }).click();
  await one.page.fill("#add-passkey-name", "Backup key");
  await one.page.getByRole("button", { name: "Create passkey" }).click();
  await one.page.waitForURL(base + "/settings?done=passkey-added");
  await removeButtons.first().click();
  await one.page.locator('dialog[open] button[value="remove-passkey"]').click();
  await one.page.waitForURL(base + "/sign-in");
  await one.page.getByRole("button", { name: "Use passkey" }).click();
  await one.page.waitForURL(base + "/");

  // 6. Empty analytics mode on an uncached site shows quiet state cleanly.
  await setMode("empty");
  await one.page.goto(base + "/sites/docs.example.com?period=24h");
  await one.page.getByRole("heading", { name: "No agents came in this time" }).waitFor();
  await setMode("ok");

  // 7. No sideways overflow at 1440, 820, and 390 across every page.
  const layoutRoutes = [
    "/",
    "/?agent=OpenAI",
    "/sites",
    "/sites/example.com",
    "/sites/minimal.example.com",
    "/sites/new",
    "/sites/new?domain=example.com",
    "/agents",
    "/settings",
  ];
  for (const width of [1440, 820, 390]) {
    await one.page.setViewportSize({ width, height: 900 });
    for (const route of layoutRoutes) {
      await one.page.goto(base + route);
      await checkOverflow(one.page, `${route}@${width}`);
    }
  }

  assert.deepEqual(errors, [], `unexpected browser errors:\n${errors.join("\n")}`);
  console.log("pages: ok");
} finally {
  await browser.close();
}
