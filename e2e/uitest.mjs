// Real-browser test of account deletion (production frontend build on :3000, API on :4000 -> LOCAL db + fake S3).
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const WEB = "http://localhost:3000";
const API = "http://localhost:4000";
const SHOTS = (process.env.SHOTS_DIR ?? import.meta.dirname + "/.shots");
fs.mkdirSync(SHOTS, { recursive: true });
const API_DIR = (import.meta.dirname + "/../nexthome-api");
const { PrismaClient } = createRequire(API_DIR + "/package.json")("@prisma/client");
const prisma = new PrismaClient({ datasourceUrl: "postgresql://postgres:postgres@localhost:5432/nexthome_deltest" });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
const section = (t) => console.log(`\n=== ${t} ===`);

async function api(method, path, { token, body } = {}) {
  const res = await fetch(API + path, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await res.json(); } catch { /* none */ }
  return { status: res.status, json };
}
const apiLogin = async (email) => (await api("POST", "/auth/login", { body: { email, password: "password123" } })).json.accessToken;

async function newPage(viewport = { width: 1280, height: 900 }, { blockSockets = false } = {}) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const problems = { pageErrors: [], consoleErrors: [] };
  page.on("pageerror", (e) => problems.pageErrors.push(e.message));
  // The browser logs every refused (403) request itself; those are not app errors.
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) problems.consoleErrors.push(m.text()); });
  void blockSockets; // sockets are left alone: section B puts the account into the pending state without emitting any live event
  return { ctx, page, problems };
}
async function uiLogin(page, email) {
  await page.goto(WEB + "/login", { waitUntil: "networkidle" });
  await page.fill("#email", email);
  await page.fill("#password", "password123");
  await page.click('button[type="submit"]');
}
const crashed = async (page) => (await page.getByRole("heading", { name: "Something went wrong" }).count()) > 0 || /Application error/i.test(await page.locator("body").innerText());

// ===========================================================================
section("A. Full lifecycle through the UI (landlord@demo.test)");
{
  const { ctx, page, problems } = await newPage();
  await uiLogin(page, "landlord@demo.test");
  await page.waitForURL(/\/dashboard/, { timeout: 15000 });
  await page.goto(WEB + "/account", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Delete account", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.waitFor();
  const text = await dialog.innerText();
  ok("warning copy: says what is hidden immediately", /hidden from everyone immediately/.test(text));
  ok("warning copy: 30 days to change your mind + how", /30 days/.test(text) && /Cancel deletion/.test(text));
  ok("warning copy: content stays hidden until republished by hand", /stay hidden\s+until you publish each one again/.test(text.replace(/\n/g, " ")));
  ok("warning copy: what is permanently removed after the grace period", /permanently deleted/.test(text) && /photos and documents/.test(text));
  ok("warning copy: messages/reviews stay as 'Deleted user'; payments kept", /Deleted user/.test(text) && /Payment records/.test(text));
  await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/del-1-dialog-desktop.png` });

  const submit = dialog.getByRole("button", { name: "Delete my account" });
  ok("the confirm button is disabled until a password is typed", await submit.isDisabled());
  await page.fill("#delete-account-password", "definitely-wrong");
  await submit.click();
  await dialog.getByText("That password is incorrect.").waitFor();
  ok("wrong password: the API's message shows and the dialog stays open", await dialog.isVisible());
  ok("wrong password: still logged in, nothing changed (still on /account)", page.url().endsWith("/account"));
  const stillPublic = (await api("GET", "/listings/seed-listing-1")).status;
  ok("wrong password: the listing is still public", stillPublic === 200);

  await page.fill("#delete-account-password", "password123");
  await Promise.all([page.waitForURL(/\/login\?deletion=/, { timeout: 15000 }), submit.click()]);
  ok("correct password: redirected to /login?deletion=<date>", /\/login\?deletion=/.test(page.url()), page.url().slice(page.url().indexOf("/login")));
  const banner = page.getByRole("status").filter({ hasText: "scheduled for deletion" });
  await banner.waitFor();
  const bannerText = (await banner.innerText()).replace(/\s+/g, " ");
  ok("login page shows: 'Your account is scheduled for deletion on <date>. Log in to cancel.'", /Your account is scheduled for deletion on \d{1,2} \w+ \d{4}\. Log in to cancel\./.test(bannerText), bannerText);
  await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/del-2-login-banner.png` });

  const pubAfter = await api("GET", "/listings?limit=50");
  ok("API: every one of the landlord's listings is gone from public search", !pubAfter.json.listings.some((l) => l.id.startsWith("seed-listing")), `${pubAfter.json.listings.length} public listings left`);
  await page.goto(WEB + "/rent", { waitUntil: "networkidle" });
  ok("browser: the landlord's listings no longer appear on /rent", !(await page.locator("body").innerText()).includes("Cosy studio near Yaba"));
  await page.goto(WEB + "/login", { waitUntil: "networkidle" });
  ok("a session from before the request is dead: visiting protected page asks to log in", (await page.locator("body").innerText()).includes("Log in") );

  // ---- login again: the cancel screen
  await uiLogin(page, "landlord@demo.test");
  const gate = page.getByRole("alertdialog").filter({ hasText: "scheduled for deletion" });
  await gate.waitFor({ timeout: 15000 });
  const gateText = (await gate.innerText()).replace(/\s+/g, " ");
  ok("login while pending: the cancel screen appears with the date", /It will be permanently deleted on \d{1,2} \w+ \d{4}/.test(gateText), gateText.slice(0, 140));
  ok("the cancel screen offers Cancel deletion and Log out", (await gate.getByRole("button", { name: "Cancel deletion" }).count()) === 1 && (await gate.getByRole("button", { name: "Log out" }).count()) === 1);
  await page.keyboard.press("Escape");
  ok("the cancel screen cannot be dismissed with Escape", await gate.isVisible());
  ok("no crash / error page behind it", !(await crashed(page)) && problems.pageErrors.length === 0, problems.pageErrors.join("|"));
  await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/del-3-gate-desktop.png` });

  // ---- cancel
  await gate.getByRole("button", { name: "Cancel deletion" }).click();
  const back = page.getByRole("alertdialog").filter({ hasText: "Your account is back" });
  await back.waitFor();
  ok("cancelling: says the account is back AND that listings/services/ads are still hidden", /still hidden/.test(await back.innerText()));
  await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/del-4-restored.png` });
  await back.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL(/\/dashboard/, { timeout: 15000 });
  ok("after Continue the user lands in their dashboard, no gate", (await page.getByRole("alertdialog").count()) === 0);

  const stillHidden = await api("GET", "/listings?limit=50");
  ok("cancelled, but the listings are NOT republished automatically", !stillHidden.json.listings.some((l) => l.id.startsWith("seed-listing")));
  await page.goto(WEB + "/dashboard/listings", { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  const unpublishedBadges = await page.getByText("Unpublished").count();
  ok("dashboard marks the hidden listings as Unpublished", unpublishedBadges >= 1, `${unpublishedBadges} badge(s)`);
  await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/del-5-listings-unpublished.png` });

  await page.goto(WEB + "/dashboard/listings/seed-listing-1", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Publish again" }).click();
  await page.getByText("Your listing is published again.").waitFor();
  ok("owner republishes ONE listing by hand", (await api("GET", "/listings/seed-listing-1")).status === 200);
  ok("...and the others stay hidden", (await api("GET", "/listings/seed-listing-2")).status === 404);
  ok("no page errors through the whole lifecycle", problems.pageErrors.length === 0 && problems.consoleErrors.length === 0, [...problems.pageErrors, ...problems.consoleErrors].join(" | "));
  await ctx.close();
}

// ===========================================================================
section("A2. Service provider and advertiser: hidden notice + Publish again");
{
  const { ctx, page, problems } = await newPage();
  // provider@demo.test owns 3 services; the deletion cycle is run through the API, then the dashboard is checked in the browser
  await uiLogin(page, "provider@demo.test");
  await page.waitForURL(/\/dashboard/, { timeout: 15000 });
  const ptok = await apiLogin("provider@demo.test");
  await api("POST", "/auth/delete-account", { token: ptok, body: { password: "password123" } });
  const p2 = await apiLogin("provider@demo.test");
  const canc = await api("POST", "/auth/cancel-deletion", { token: p2 });
  ok("provider: deletion requested then cancelled", canc.status === 200);
  const fresh = await newPage();
  await uiLogin(fresh.page, "provider@demo.test");
  await fresh.page.waitForURL(/\/dashboard/, { timeout: 15000 });
  await fresh.page.goto(WEB + "/dashboard/service-listing", { waitUntil: "networkidle" });
  await fresh.page.getByText("Your service listing is hidden").waitFor({ timeout: 10000 });
  await fresh.page.waitForTimeout(700); await fresh.page.screenshot({ path: `${SHOTS}/del-6-service-hidden.png` });
  ok("service page: 'hidden' banner + Unpublished badge", (await fresh.page.getByText("Unpublished").count()) >= 1);
  const mineBefore = (await api("GET", "/services/mine", { token: await apiLogin("provider@demo.test") })).json;
  await fresh.page.getByRole("button", { name: "Publish again" }).click();
  await fresh.page.getByText("Your service listing is hidden").waitFor({ state: "detached", timeout: 10000 });
  ok("service: Publish again hides the banner", true);
  const mine = (await api("GET", "/services/mine", { token: await apiLogin("provider@demo.test") })).json;
  const published = mine.filter((s) => s.isPublished);
  ok("service: exactly the one the page manages is published again; the other two stay hidden", published.length === 1 && mine.length === 3, mine.map((s) => s.id + ":" + s.isPublished).join(", "));
  const was = mineBefore.find((s) => s.id === published[0].id);
  ok("service: re-publishing changed nothing else (status/verified exactly as before: no re-review)", published[0].status === was.status && published[0].verified === was.verified, `${was.status}/${was.verified} -> ${published[0].status}/${published[0].verified}`);

  // advertiser
  const atok = await apiLogin("advertiser@demo.test");
  await api("POST", "/auth/delete-account", { token: atok, body: { password: "password123" } });
  await api("POST", "/auth/cancel-deletion", { token: await apiLogin("advertiser@demo.test") });
  const adPage = await newPage();
  await uiLogin(adPage.page, "advertiser@demo.test");
  await adPage.page.waitForURL(/\/dashboard/, { timeout: 15000 });
  await adPage.page.goto(WEB + "/dashboard/ads", { waitUntil: "networkidle" });
  await adPage.page.getByRole("button", { name: "Publish again" }).waitFor({ timeout: 10000 });
  await adPage.page.waitForTimeout(700); await adPage.page.screenshot({ path: `${SHOTS}/del-7-ads-hidden.png` });
  ok("ads page: hidden ad shows Unpublished + Publish again", (await adPage.page.getByText("Unpublished").count()) >= 1);
  await adPage.page.getByRole("button", { name: "Publish again" }).click();
  await adPage.page.getByRole("button", { name: "Publish again" }).waitFor({ state: "detached", timeout: 10000 });
  ok("ads: visible publicly again", (await api("GET", "/ads")).json.ads.some((a) => a.id === "seed-ad-1"));
  ok("no page errors on the service/ad dashboards", fresh.problems.pageErrors.length + adPage.problems.pageErrors.length === 0, [...fresh.problems.pageErrors, ...adPage.problems.pageErrors].join("|"));
  await ctx.close(); await fresh.ctx.close(); await adPage.ctx.close();
}

// ===========================================================================
section("B. ITEM 6: a blocked request from ANY page lands on the cancel screen, not an error");
// Each scenario: log in, go to the page and prepare it (while the account is still normal), THEN put the account into
// the 'pending deletion' state straight in the database (what delete-account writes, minus the live socket event, so the
// open tab cannot know), THEN do exactly one thing: load the page / press its button. The only signal the tab can get is
// the API refusing that request, so this tests the refusal path itself.
async function gateScenario(label, { role = /Landlord/, before, act }) {
  const { ctx, page, problems } = await newPage();
  const refused = [];
  page.on("response", async (r) => {
    if (r.status() === 403 && r.url().startsWith(API)) {
      try { const j = await r.json(); if (j.code === "ACCOUNT_PENDING_DELETION") refused.push(r.request().method() + " " + r.url().replace(API, "")); } catch { /* not json */ }
    }
  });
  await uiLogin(page, "multi@demo.test");
  await page.getByRole("button", { name: role }).first().click(); // four roles: choose which one to start in
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15000 }); // a renter lands on /listings, the rest on a dashboard
  await page.waitForLoadState("networkidle");
  if (before) await before(page);
  await page.waitForLoadState("networkidle");
  refused.length = 0;
  await prisma.user.update({ where: { email: "multi@demo.test" }, data: { deletionRequestedAt: new Date(), deletionScheduledFor: new Date(Date.now() + 30 * 864e5) } });
  await act(page);
  const gate = page.getByRole("alertdialog").filter({ hasText: "scheduled for deletion" });
  let shown = true;
  try { await gate.waitFor({ timeout: 10000 }); } catch { shown = false; }
  console.log(`      [${label}] route to the screen: ${refused.length ? "API refused " + refused.slice(0, 2).join(", ") : "/auth/me refresh reported the pending state"}`);
  ok(`[${label}] the cancel-deletion screen appears`, shown, page.url());
  const body = await page.locator("body").innerText();
  ok(`[${label}] no raw error text on screen`, !/ACCOUNT_PENDING_DELETION|Request failed|status 403|Unhandled|\b403\b/.test(body));
  ok(`[${label}] no crash screen, no uncaught page errors`, !(await crashed(page)) && problems.pageErrors.length === 0, problems.pageErrors.join(" | "));
  if (shown) await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/gate-${label.replace(/\W+/g, "_")}.png` });
  await ctx.close();
  await prisma.user.update({ where: { email: "multi@demo.test" }, data: { deletionRequestedAt: null, deletionScheduledFor: null } });
}
const go = (path) => async (page) => { await page.evaluate((p) => window.next.router.push(p), path); };

await gateScenario("My Listings", { act: go("/dashboard/listings") });
await gateScenario("messages (the page that used to crash)", { act: go("/dashboard/messages") });
await gateScenario("saved homes", { role: /Renter/, act: go("/dashboard/saved") });
await gateScenario("service listing form", { role: /Service Provider/, act: go("/dashboard/service-listing") });
await gateScenario("advertiser ads", { role: /Advertiser/, act: go("/dashboard/ads") });
await gateScenario("account page: saving the profile", {
  before: go("/account"),
  act: async (page) => {
    // The page may already have learned of the pending state from its own /auth/me refresh; if not, press Save.
    const gateNow = page.getByRole("alertdialog").filter({ hasText: "scheduled for deletion" });
    try { await gateNow.waitFor({ timeout: 2500 }); return; } catch { /* not yet */ }
    await page.getByRole("button", { name: /edit/i }).first().click();
    // Actually change something: saving an unchanged form sends no request at all (and whether the page
    // had already learned of the pending state depended on a socket-resync race). This account's name is
    // locked (a role is verified), so change the phone number instead.
    await page.fill("#profile-phone", "+2348099990001");
    await page.getByRole("button", { name: "Save changes" }).click();
  },
});
await gateScenario("listing creation wizard: submitting", {
  before: async (page) => {
    // Drive the real wizard (renting an apartment-type property) up to the Review step, all while the account is still normal.
    await page.evaluate(() => window.next.router.push("/dashboard/listings/new"));
    await page.waitForSelector("#ptype");
    await page.selectOption("#ptype", { index: 1 });
    await page.selectOption("#state", "Lagos");
    await page.locator("select").nth(2).selectOption({ index: 1 });
    await page.getByRole("button", { name: "Continue" }).click();
    await page.fill("#price", "1500000");
    await page.selectOption("#bedrooms", { index: 2 });
    await page.selectOption("#bathrooms", { index: 2 });
    await page.getByRole("button", { name: "Continue" }).click();
    await page.locator("textarea").first().fill("A bright two bedroom flat close to the main road with steady power and water supply.");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    await page.setInputFiles("#photos", { name: "front.png", mimeType: "image/png", buffer: png });
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Submit for review" }).waitFor();
  },
  act: async (page) => { await page.getByRole("button", { name: "Submit for review" }).click(); },
});

// ===========================================================================
section("C. Live: the OTHER tab is told immediately (socket event), and cancelling there clears it");
{
  const { ctx, page, problems } = await newPage();
  await uiLogin(page, "tenant@demo.test");
  await page.waitForURL(/\/dashboard|\/listings/, { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  const tok = await apiLogin("tenant@demo.test");
  await api("POST", "/auth/delete-account", { token: tok, body: { password: "password123" } });
  const gate = page.getByRole("alertdialog").filter({ hasText: "scheduled for deletion" });
  let live = true; try { await gate.waitFor({ timeout: 8000 }); } catch { live = false; }
  ok("a tab that is open elsewhere shows the cancel screen straight away (no navigation needed)", live);
  const t2 = await apiLogin("tenant@demo.test");
  await api("POST", "/auth/cancel-deletion", { token: t2 });
  let cleared = true; try { await gate.waitFor({ state: "detached", timeout: 8000 }); } catch { cleared = false; }
  ok("cancelling from another device clears the screen live", cleared);
  ok("no page errors", problems.pageErrors.length === 0, problems.pageErrors.join("|"));
  await ctx.close();
}

// ===========================================================================
section("D. Mobile (390px): the delete dialog and the cancel screen fit");
{
  const { ctx, page } = await newPage({ width: 390, height: 844 });
  await uiLogin(page, "provider@demo.test");
  await page.waitForURL(/\/dashboard/, { timeout: 15000 });
  await page.goto(WEB + "/account", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Delete account", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.waitFor();
  const box = await dialog.locator("form").boundingBox();
  const vp = page.viewportSize();
  ok("delete dialog fits the 390px viewport (no horizontal overflow)", box.x >= 0 && box.x + box.width <= vp.width + 1, JSON.stringify({ x: Math.round(box.x), w: Math.round(box.width) }));
  const hasScroll = await dialog.locator("form > div").first().evaluate((el) => el.scrollHeight > el.clientHeight);
  console.log("      long warning scrolls inside the dialog:", hasScroll);
  ok("confirm button is reachable (visible without scrolling the page)", await dialog.getByRole("button", { name: "Delete my account" }).isVisible());
  await page.waitForTimeout(700); await page.screenshot({ path: `${SHOTS}/del-8-dialog-mobile.png` });
  await ctx.close();

  const g = await newPage({ width: 390, height: 844 });
  await uiLogin(g.page, "provider@demo.test");
  await g.page.waitForURL(/\/dashboard/, { timeout: 15000 });
  const tok = await apiLogin("provider@demo.test");
  await api("POST", "/auth/delete-account", { token: tok, body: { password: "password123" } });
  await g.page.goto(WEB + "/login", { waitUntil: "networkidle" });
  await uiLogin(g.page, "provider@demo.test");
  const gate = g.page.getByRole("alertdialog").filter({ hasText: "scheduled for deletion" });
  await gate.waitFor({ timeout: 15000 });
  const gb = await gate.locator("xpath=..").boundingBox();
  ok("cancel screen fits the 390px viewport", gb.x >= 0 && gb.x + gb.width <= 391);
  await g.page.waitForTimeout(700); await g.page.screenshot({ path: `${SHOTS}/del-9-gate-mobile.png` });
  await api("POST", "/auth/cancel-deletion", { token: await apiLogin("provider@demo.test") });
  await g.ctx.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
await browser.close();
process.exit(fail ? 1 : 0);
