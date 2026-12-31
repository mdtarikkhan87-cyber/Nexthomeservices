// Browser check: the "refunds failed" notice on the admin Overview (web :3000, API :4000, throwaway local stack in CI).
//
// EVERY /admin/billing/* answer is made up in this file. Nothing here can ask the real API for billing data or
// send a refund, and no request may leave the machine:
//   - a request to /admin/billing/* is always answered by fakeBilling() below (never route.continue());
//   - POST /admin/refunds/:id/retry is answered here too (never route.continue()), and counts as unexpected;
//   - any request to a host that is not localhost / 127.0.0.1 is aborted, and the test fails if one was tried.
// Sign-in, the app's own files and Overview's other admin lists go to the local stack.
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const WEB = "http://localhost:3000";
const SHOTS = (process.env.SHOTS_DIR ?? import.meta.dirname + "/.shots");
fs.mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
const section = (t) => console.log(`\n=== ${t} ===`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------------------------
// The fake API
// ---------------------------------------------------------------------------------------------------------------------
const failedRefund = (i) => ({
  id: `rf${i}`, status: "failed", amountKobo: 100000, reason: "cancellation", daysCharged: null, chargedKobo: null, feeKobo: null,
  failureReason: "could_not_reach_paystack", attempts: 1, paystackRefundId: null, expectedAt: null, processedAt: null,
  createdAt: new Date(Date.UTC(2026, 5, 1, 12 - i)).toISOString(), user: { id: `u${i}`, name: `Payer ${i}`, email: `payer${i}@example.test`, deleted: false },
  payment: { reference: `nh-ref-${i}`, paystackTransactionId: `88${i}`, amountKobo: 500000, currency: "NGN" }, canRetry: true,
});

const fake = { total: 3, fail: false };
const log = [];          // every billing GET: { tab, params }
const unexpected = [];   // anything else aimed at billing or at a refund retry
const nonLocal = [];     // hosts that were tried and aborted

const CORS = { "access-control-allow-origin": WEB, "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "GET,POST,PATCH,OPTIONS" };
const json = (route, status, body) => route.fulfill({ status, headers: CORS, contentType: "application/json", body: JSON.stringify(body) });

const fakeBilling = async (route, req, url) => {
  if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
  if (req.method() !== "GET" || url.pathname !== "/admin/billing/refunds") {
    unexpected.push(`${req.method()} ${url.pathname}`);
    return json(route, 404, { message: "Not found." });
  }
  const params = Object.fromEntries(url.searchParams);
  log.push({ tab: "refunds", params });
  if (fake.fail) return json(route, 500, { message: "boom" });
  const pageSize = Number(params.pageSize ?? 25), page = Number(params.page ?? 1);
  const all = Array.from({ length: fake.total }, (_, i) => failedRefund(i));
  return json(route, 200, { items: all.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: fake.total, totalPages: Math.max(1, Math.ceil(fake.total / pageSize)) });
};

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
const handle = async (route) => {
  const req = route.request();
  const url = new URL(req.url());
  if (!LOCAL.has(url.hostname)) { nonLocal.push(url.host); return route.abort("blockedbyclient"); }
  if (url.port === "4000" && (url.pathname === "/admin/billing" || url.pathname.startsWith("/admin/billing/"))) return fakeBilling(route, req, url);
  if (url.port === "4000" && /^\/admin\/refunds\/[^/]+\/retry$/.test(url.pathname)) {
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    unexpected.push(`${req.method()} ${url.pathname}`);
    return json(route, 409, { message: "Not in this test." });
  }
  return route.continue();
};

// ---------------------------------------------------------------------------------------------------------------------
// The browser
// ---------------------------------------------------------------------------------------------------------------------
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const errors = [];
const openPage = async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.route("**/*", handle);
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  return page;
};
const signIn = async (page, email) => {
  await page.goto(WEB + "/login", { waitUntil: "networkidle" });
  await page.fill("#email", email); await page.fill("#password", "password123"); await page.click('button[type="submit"]');
  await page.waitForURL((url) => url.pathname !== "/login", { timeout: 15000 });
};
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn().catch(() => false)) return true; await sleep(100); } return false; };
const bodyText = (page) => page.locator("body").innerText();
const shows = (page, pattern) => until(async () => pattern.test(await bodyText(page)));
const notice = (page) => page.getByRole("status").filter({ hasText: /refunds? failed/i });
// Next.js always renders its own hidden role="alert"; count only the app's alerts.
const appAlerts = (page) => page.locator('[role="alert"]:not(#__next-route-announcer__)');
const TILES = /pending users/i;

// ---------------------------------------------------------------------------------------------------------------------
section("1. Not an admin: no notice, and nothing asked");
{
  const other = await openPage();
  await signIn(other, "landlord@demo.test");
  await other.goto(WEB + "/admin", { waitUntil: "domcontentloaded" });
  const blocked = await shows(other, /for admins only/i);
  await sleep(300);
  ok("a signed-in non-admin sees the admins-only screen", blocked);
  ok("...no refund notice", (await notice(other).count()) === 0);
  ok("...and no billing request was sent", log.length === 0, JSON.stringify(log));
  await other.context().close();
}

const page = await openPage();
await signIn(page, "admin@demo.test");
// Signing in lands on Overview, which asks once. Let that request arrive before counting requests per visit.
await until(async () => log.length > 0);

/** Loads Overview afresh and waits for the fake endpoint to have been asked. Returns the requests of this visit. */
const visit = async () => {
  const before = log.length;
  await page.goto(WEB + "/admin", { waitUntil: "domcontentloaded" });
  await until(async () => log.length > before);
  await shows(page, TILES);
  return log.slice(before);
};

section("2. Failed refunds: the notice shows the count and links to them");
fake.total = 3;
{
  const asked = await visit();
  await notice(page).waitFor();
  const sent = asked[0]?.params ?? {};
  ok("one request: status=failed, page 1, one row, nothing else", asked.length === 1 && JSON.stringify(Object.keys(sent).sort()) === JSON.stringify(["page", "pageSize", "status"]) && sent.status === "failed" && sent.page === "1" && sent.pageSize === "1", JSON.stringify(asked));
  const text = await notice(page).innerText();
  ok("it says how many", /3 refunds failed/i.test(text), text);
  ok("it says what to do", /these refunds didn't go through/i.test(text), text);
  ok("it shows no money amount", !/₦/.test(text), text);
  const link = notice(page).getByRole("link", { name: /review failed refunds/i });
  ok("it links to the failed refunds", (await link.getAttribute("href")) === "/admin/billing?tab=refunds&status=failed", String(await link.getAttribute("href")));
  ok("the Overview tiles are there too", TILES.test(await bodyText(page)));
  await page.screenshot({ path: `${SHOTS}/overview-failed-refunds.png` });

  await link.click();
  await until(async () => (await page.locator('ul[aria-label="Refunds"] > li').count()) === 3);
  const params = new URL(page.url()).searchParams;
  ok("clicking it opens Billing on the failed refunds", new URL(page.url()).pathname === "/admin/billing" && params.get("tab") === "refunds" && params.get("status") === "failed", page.url());
  ok("...listing them", (await page.locator('ul[aria-label="Refunds"] > li').count()) === 3);
}

fake.total = 1;
await visit();
await notice(page).waitFor();
ok("one failed refund is singular", /1 refund failed/i.test(await notice(page).innerText()), await notice(page).innerText());

section("3. No failed refunds: nothing at all");
fake.total = 0;
{
  const asked = await visit();
  await sleep(300);
  ok("it was asked", asked.length === 1, String(asked.length));
  ok("no notice", (await notice(page).count()) === 0);
  ok("the Overview tiles are there", TILES.test(await bodyText(page)));
}

section("4. The request fails: no notice, and Overview is unaffected");
fake.total = 3;
fake.fail = true;
{
  const asked = await visit();
  await sleep(300);
  ok("it was asked", asked.length === 1, String(asked.length));
  ok("no notice", (await notice(page).count()) === 0);
  ok("no error is shown", (await appAlerts(page).count()) === 0 && !/couldn't load/i.test(await bodyText(page)));
  ok("the Overview tiles are there", TILES.test(await bodyText(page)));
}

section("5. Nothing left the machine and nothing unplanned was asked");
ok("only the refunds list was requested, and nothing was retried", unexpected.length === 0, unexpected.join(", "));
ok("no request to any host but localhost was attempted", nonLocal.length === 0, [...new Set(nonLocal)].join(", "));
ok("no uncaught page errors", errors.length === 0, errors.slice(0, 3).join(" | "));

await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
