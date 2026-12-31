// Browser check: the admin Billing area (web :3000, API :4000, throwaway local stack in CI).
//
// EVERY /admin/billing/* answer and EVERY refund-retry answer is made up in this file. Nothing here can ask the
// real API for billing data or send a refund, and no request may leave the machine:
//   - a request to /admin/billing/* is always answered by fakeBilling() below (never route.continue());
//   - POST /admin/refunds/:id/retry is always answered by fakeRetry() below (never route.continue()), so no
//     refund can reach Paystack, real or fake;
//   - any request to a host that is not localhost / 127.0.0.1 is aborted, and the test fails if one was tried
//     (this protects against a build whose NEXT_PUBLIC_API_URL points at production).
// Only sign-in and the app's own files go to the local stack.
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
// Made-up data
// ---------------------------------------------------------------------------------------------------------------------
const iso = (hoursAgo) => new Date(Date.UTC(2026, 5, 1, 12, 0, 0) - hoursAgo * 3600e3).toISOString();
const person = (i) => ({ id: `u${i}`, name: `Payer ${i}`, email: `payer${i}@example.test`, deleted: false });
const GONE = { id: "ugone", name: "Deleted user", email: null, deleted: true };
const ADA = { id: "ua", name: "Ada Obi", email: "ada@example.test", deleted: false };
const BOLA = { id: "ub", name: "Bola Ade", email: "bola@example.test", deleted: false };
const CHI = { id: "uc", name: "Chi Eze", email: "chi@example.test", deleted: false };

// 60 payments, newest first: three pages of 25 / 25 / 10.
const payments = Array.from({ length: 60 }, (_, i) => {
  const status = i % 7 === 3 ? "failed" : i % 5 === 2 ? "pending" : "confirmed";
  const annual = i % 4 === 0;
  return {
    id: `p${i}`, reference: `nh-fake-${String(i).padStart(3, "0")}`, paystackTransactionId: status === "confirmed" ? String(990000 + i) : null,
    status, method: "paystack", amountKobo: annual ? 5000000 : 500000, creditKobo: 0, currency: "NGN",
    plan: annual ? "annual" : "monthly", planLabel: annual ? "Annual" : "Monthly", intent: "new", listingId: null,
    failureReason: status === "failed" ? "declined" : null, paidAt: status === "confirmed" ? iso(i) : null, createdAt: iso(i),
    user: i === 1 ? GONE : person(i), refund: null,
  };
});
payments[5].refund = { id: "rf1", status: "failed" }; // payment nh-fake-005 has a failed refund

const subscriptions = [
  { id: "s1", user: ADA, plan: "monthly", planLabel: "Monthly", status: "active", storedStatus: "active", currentPeriodStart: iso(100), currentPeriodEnd: iso(-500), contractStartedAt: iso(100), amountPaidKobo: 500000, cancelRequestedAt: null, cancelledAt: null, scheduledPlan: null, lastPayment: { reference: "nh-fake-005", paystackTransactionId: "990005" }, createdAt: iso(100) },
  { id: "s2", user: BOLA, plan: "annual", planLabel: "Annual", status: "expired", storedStatus: "active", currentPeriodStart: iso(9000), currentPeriodEnd: iso(50), contractStartedAt: iso(9000), amountPaidKobo: 5000000, cancelRequestedAt: null, cancelledAt: null, scheduledPlan: null, lastPayment: { reference: "nh-fake-010", paystackTransactionId: "990010" }, createdAt: iso(9000) },
  { id: "s3", user: CHI, plan: "monthly", planLabel: "Monthly", status: "cancelled", storedStatus: "cancelled", currentPeriodStart: iso(300), currentPeriodEnd: iso(-400), contractStartedAt: iso(300), amountPaidKobo: 500000, cancelRequestedAt: iso(290), cancelledAt: iso(290), scheduledPlan: null, lastPayment: null, createdAt: iso(300) },
];

const refundRow = (id, status, user, amountKobo, reason, extra = {}) => ({
  id, status, amountKobo, reason, daysCharged: null, chargedKobo: null, feeKobo: null, failureReason: null, attempts: 1,
  paystackRefundId: null, expectedAt: null, processedAt: null, createdAt: iso(3), user,
  payment: { reference: `nh-ref-${id}`, paystackTransactionId: `88${id.replace(/\D/g, "")}`, amountKobo: 500000, currency: "NGN" },
  canRetry: status === "failed", ...extra,
});
const refunds = [
  refundRow("rf1", "failed", ADA, 433333, "cancellation", { daysCharged: 1, chargedKobo: 16667, feeKobo: 50000, failureReason: "could_not_reach_paystack", payment: { reference: "nh-fake-005", paystackTransactionId: "990005", amountKobo: 500000, currency: "NGN" } }),
  refundRow("rf2", "failed", BOLA, 100000, "stale_upgrade", { failureReason: "missing_transaction_id" }),
  refundRow("rf3", "failed", GONE, 250000, "stale_purchase", { failureReason: "payments_not_configured" }),
  refundRow("rf4", "processed", CHI, 100000, "stale_addon", { paystackRefundId: "rfp-4", processedAt: iso(1) }),
  refundRow("rf5", "pending", person(9), 100000, "cancellation", { paystackRefundId: "rfp-5", expectedAt: iso(-100) }),
];

const DATA = { payments, subscriptions, refunds };
const SEARCH_FIELDS = {
  payments: (p) => [p.reference, p.paystackTransactionId, p.user.name, p.user.email],
  subscriptions: (s) => [s.user.name, s.user.email, s.lastPayment?.reference],
  refunds: (r) => [r.payment.reference, r.payment.paystackTransactionId, r.paystackRefundId, r.user.name, r.user.email],
};
const FILTER_FIELD = { payments: { status: "status", intent: "intent", plan: "plan" }, subscriptions: { status: "status", plan: "plan" }, refunds: { status: "status", reason: "reason" } };

// ---------------------------------------------------------------------------------------------------------------------
// The fake API
// ---------------------------------------------------------------------------------------------------------------------
const CORS = { "access-control-allow-origin": WEB, "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "GET,POST,PATCH,OPTIONS" };
const json = (route, status, body) => route.fulfill({ status, headers: CORS, contentType: "application/json", body: JSON.stringify(body) });

const mode = { payments: "ok", subscriptions: "ok", refunds: "ok" };   // ok | fail | empty | slow
const retry = { mode: "failed", posts: [] };                           // processed | pending | failed | 500 | 409 | slow-pending
const log = [];                                                        // every billing GET: { tab, params }
const unexpected = [];                                                 // anything to /admin/billing that is not a known GET
const nonLocal = [];                                                   // hosts that were tried and aborted

const fakeBilling = async (route, req, url) => {
  if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
  const tab = url.pathname.replace("/admin/billing/", "");
  if (req.method() !== "GET" || !DATA[tab]) {
    unexpected.push(`${req.method()} ${url.pathname}`);
    return json(route, 404, { message: "Not found." });
  }
  const params = Object.fromEntries(url.searchParams);
  log.push({ tab, params });
  if (mode[tab] === "fail") return json(route, 500, { message: "boom" });
  if (mode[tab] === "slow") await sleep(1500);
  if (mode[tab] === "empty") return json(route, 200, { items: [], page: 1, pageSize: 25, total: 0, totalPages: 1 });

  const q = (params.q ?? "").toLowerCase();
  let rows = DATA[tab].filter((row) => {
    for (const [param, field] of Object.entries(FILTER_FIELD[tab])) if (params[param] && row[field] !== params[param]) return false;
    if (tab === "payments") {
      if (params.from && row.createdAt.slice(0, 10) < params.from) return false;
      if (params.to && row.createdAt.slice(0, 10) > params.to) return false;
    }
    if (q && !SEARCH_FIELDS[tab](row).some((v) => typeof v === "string" && v.toLowerCase().includes(q))) return false;
    return true;
  });
  const pageSize = Number(params.pageSize ?? 25), page = Number(params.page ?? 1);
  return json(route, 200, { items: rows.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / pageSize)) });
};

const fakeRetry = async (route, req, url) => {
  if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
  const id = url.pathname.split("/")[3];
  retry.posts.push(id);
  const refund = refunds.find((r) => r.id === id);
  if (retry.mode === "500") return json(route, 500, { message: "Couldn't send that refund." });
  if (retry.mode === "409") return json(route, 409, { message: "Only a failed refund can be retried." });
  if (retry.mode === "slow-pending") await sleep(1200);
  if (retry.mode === "failed") {
    refund.attempts += 1; refund.failureReason = "insufficient_balance";
    return json(route, 200, { id, status: "failed", failureReason: "insufficient_balance" });
  }
  const status = retry.mode === "processed" ? "processed" : "pending";
  Object.assign(refund, { status, canRetry: false, failureReason: null, paystackRefundId: `rfp-${id}`, processedAt: status === "processed" ? iso(0) : null });
  return json(route, 200, { id, status, failureReason: null });
};

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
const handle = async (route) => {
  const req = route.request();
  const url = new URL(req.url());
  if (!LOCAL.has(url.hostname)) { nonLocal.push(url.host); return route.abort("blockedbyclient"); }
  // The API answers on :4000. Anything it is asked under /admin/billing is ours to answer, never the real API's.
  if (url.port === "4000" && (url.pathname === "/admin/billing" || url.pathname.startsWith("/admin/billing/"))) return fakeBilling(route, req, url);
  if (url.port === "4000" && /^\/admin\/refunds\/[^/]+\/retry$/.test(url.pathname)) return fakeRetry(route, req, url);
  return route.continue(); // sign-in and the app's own files only
};

// ---------------------------------------------------------------------------------------------------------------------
// The browser
// ---------------------------------------------------------------------------------------------------------------------
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await context.route("**/*", handle);
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));

await page.goto(WEB + "/login", { waitUntil: "domcontentloaded" });
await page.fill("#email", "admin@demo.test"); await page.fill("#password", "password123"); await page.click('button[type="submit"]');
await page.waitForTimeout(2500);

const text = () => page.locator("body").innerText();
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn().catch(() => false)) return true; await sleep(100); } return false; };
const hasText = (s) => until(async () => (await text()).includes(s));
const rows = (label) => page.locator(`ul[aria-label="${label}"] > li`);
const tabLink = (name) => page.getByRole("navigation", { name: "Billing sections" }).getByRole("link", { name });
// Next.js always renders its own hidden role="alert"; count only the app's alerts.
const appAlerts = () => page.locator('[role="alert"]:not(#__next-route-announcer__)');
const params = () => Object.fromEntries(new URL(page.url()).searchParams);
const lastRequest = (tab) => [...log].reverse().find((l) => l.tab === tab);
const go = async (path, waitFor) => { await page.goto(WEB + path, { waitUntil: "domcontentloaded" }); if (waitFor) await hasText(waitFor); };

// ---------------------------------------------------------------------------------------------------------------------
section("1. The nav item and the default tab");
await go("/admin", "Overview");
{
  const labels = (await page.locator("nav a").allInnerTexts()).map((s) => s.trim());
  ok("the nav has a Billing item, directly before Activity", labels.indexOf("Billing") !== -1 && labels.indexOf("Billing") === labels.indexOf("Activity") - 1, labels.join(", "));
}
await page.locator("nav a", { hasText: "Billing" }).first().click();
await hasText("Payer 0");
ok("clicking Billing opens /admin/billing", new URL(page.url()).pathname === "/admin/billing");
ok("the heading says Billing", (await page.locator("h1").innerText()) === "Billing");
ok("three tab links: Payments, Subscriptions, Refunds", (await page.getByRole("navigation", { name: "Billing sections" }).getByRole("link").allInnerTexts()).join(",") === "Payments,Subscriptions,Refunds");
ok("Payments is the current tab", (await tabLink("Payments").getAttribute("aria-current")) === "page" && (await tabLink("Refunds").getAttribute("aria-current")) === null);
// The first PAYMENTS request: Overview, visited above, asks for the failed-refund count first.
const firstPayments = log.find((l) => l.tab === "payments");
ok("the first request: page 1, 25 per page, nothing else", JSON.stringify(firstPayments?.params) === JSON.stringify({ page: "1", pageSize: "25" }), JSON.stringify(firstPayments));

section("2. Payments: what a row shows");
ok("25 rows on the first page", (await rows("Payments").count()) === 25);
{
  const first = await rows("Payments").first().innerText();
  ok("name and email", first.includes("Payer 0") && first.includes("payer0@example.test"));
  ok("amount from kobo (₦50,000)", first.includes("₦50,000"), first);
  ok("status badge, plan label, intent", first.includes("Paid") && first.includes("Annual") && first.includes("New or renewed"));
  ok("our reference and the Paystack transaction id", first.includes("nh-fake-000") && first.includes("990000"));
  const all = await text();
  ok("a failed payment says why", all.includes("Declined"));
  ok("a pending payment has no Paystack id (a dash)", (await rows("Payments").filter({ hasText: "Pending" }).first().innerText()).includes("—"));
  const gone = await rows("Payments").filter({ hasText: "Deleted user" }).first().innerText();
  ok("a deleted user is 'Deleted user' with no e-mail", gone.includes("Deleted user") && !gone.includes("@") && !gone.includes("deleted.invalid"), gone);
  ok("no revenue or totals of money anywhere", !/revenue|total/i.test(all));
  ok("no keys or secrets on the page", !/sk_(test|live)|pk_(test|live)|secret/i.test(all));
}
await page.screenshot({ path: `${SHOTS}/billing-payments.png` });

section("3. Paging (server-side, 25 a page, in the URL)");
{
  const prev = page.getByRole("button", { name: "Previous page" }), next = page.getByRole("button", { name: "Next page" });
  ok("'Page 1 of 3 · 60 payments'", (await text()).includes("Page 1 of 3 · 60 payments"));
  ok("Previous is disabled on page 1", await prev.isDisabled());
  await next.click();
  await hasText("Page 2 of 3");
  ok("page 2 is in the URL and was requested", params().page === "2" && lastRequest("payments").params.page === "2" && lastRequest("payments").params.pageSize === "25", JSON.stringify(params()));
  await until(async () => (await rows("Payments").count()) === 25);
  ok("page 2 shows other rows", (await rows("Payments").first().innerText()).includes("Payer 25"));
  await next.click();
  await hasText("Page 3 of 3");
  await until(async () => (await rows("Payments").count()) === 10);
  ok("the last page has the remaining 10", (await rows("Payments").count()) === 10);
  ok("Next is disabled on the last page", await next.isDisabled());
}
await go("/admin/billing?tab=payments&page=9", "Page 3 of 3");
await until(async () => (await rows("Payments").count()) === 10);
ok("a page past the end goes to the last real page", params().page === "3" && (await rows("Payments").count()) === 10, JSON.stringify(params()));

section("4. Filters: kept in the URL, page reset, Clear filters");
await go("/admin/billing?tab=payments&page=2", "Page 2 of 3");
{
  await page.getByLabel("Status").selectOption({ label: "Failed" });
  await until(async () => lastRequest("payments")?.params.status === "failed");
  ok("the filter is requested and page goes back to 1", lastRequest("payments").params.status === "failed" && lastRequest("payments").params.page === "1", JSON.stringify(lastRequest("payments")));
  ok("the URL holds it (and no page)", params().status === "failed" && params().page === undefined, JSON.stringify(params()));
  await hasText("Declined");
  const allFailed = async () => { const t = await rows("Payments").allInnerTexts(); return t.length > 0 && t.every((x) => x.includes("Failed")); };
  await until(allFailed);
  ok("every row is Failed", await allFailed());
  await page.getByLabel("Plan").selectOption({ label: "Annual" });
  await until(async () => lastRequest("payments")?.params.plan === "annual");
  ok("filters combine", lastRequest("payments").params.status === "failed" && lastRequest("payments").params.plan === "annual");
  await page.reload({ waitUntil: "domcontentloaded" });
  await hasText("Payments");
  await sleep(500);
  ok("a reload keeps the filters (selects and URL)", (await page.getByLabel("Status").inputValue()) === "failed" && (await page.getByLabel("Plan").inputValue()) === "annual" && params().status === "failed");
  await page.getByRole("button", { name: "Clear filters" }).first().click();
  // The address bar changes before React updates the dropdown: wait for all of it.
  await until(async () => params().status === undefined && params().plan === undefined && (await page.getByLabel("Status").inputValue()) === "");
  ok("Clear filters empties the URL's filters", params().status === undefined && params().plan === undefined && (await page.getByLabel("Status").inputValue()) === "");
}

section("5. Search: one request after a pause, never one per key");
await go("/admin/billing?tab=payments", "Payer 0");
{
  const search = page.getByLabel("Search payments");
  const before = log.length;
  await search.pressSequentially("Payer 1", { delay: 40 });
  await sleep(1200);
  const asked = log.slice(before);
  ok("typing 7 letters sent exactly one request", asked.length === 1, JSON.stringify(asked.map((a) => a.params.q)));
  ok("...for the whole text", asked[0]?.params.q === "Payer 1");
  ok("the URL holds the search", params().q === "Payer 1");
  const allMatch = async () => { const t = await rows("Payments").allInnerTexts(); return t.length > 0 && t.every((x) => x.includes("Payer 1")); };
  await until(allMatch);
  ok("the rows match", await allMatch());
  await search.fill("zzzz-nothing");
  await search.press("Enter");
  await hasText("No payments match these filters");
  ok("no match: says so, with a way back", (await text()).includes("No payments match these filters") && (await page.getByRole("button", { name: "Clear filters" }).count()) >= 1);
  ok("...and it is not shown as an error", (await appAlerts().count()) === 0);
  await page.getByRole("button", { name: "Clear filters" }).last().click();
  await hasText("Payer 0");
  ok("Clear filters brings the list back and empties the box", (await search.inputValue()) === "" && params().q === undefined);
  await search.fill("x".repeat(100));
  ok("the box takes at most 100 characters", (await search.inputValue()).length === 100);
}

section("6. A bad or hand-edited link is cleaned, never sent");
log.length = 0;
await go("/admin/billing?tab=payments&status=bogus&page=-3&plan=Bad-Key&from=nonsense&intent=%25&q=" + "y".repeat(150), "Payer 0");
{
  const sent = lastRequest("payments")?.params ?? {};
  ok("only valid parts were requested", sent.status === undefined && sent.plan === undefined && sent.from === undefined && sent.intent === undefined && sent.page === "1", JSON.stringify(sent));
  ok("a long search is cut to 100 characters", (sent.q ?? "").length === 100);
  ok("no request was ever refused by the server", unexpected.length === 0);
}
await go("/admin/billing?tab=nonsense", "Payer 0");
ok("an unknown tab shows Payments", (await tabLink("Payments").getAttribute("aria-current")) === "page");
log.length = 0;
await go("/admin/billing?tab=payments&from=2026-02-01&to=2026-01-01", "Fix the dates");
ok("a 'From' after a 'To' says so and sends no request", (await text()).includes("must not be after") && log.length === 0, String(log.length));
await go("/admin/billing?tab=payments&from=2026-05-31&to=2026-06-01", "Payer 0");
ok("a good date range is sent as it is", lastRequest("payments").params.from === "2026-05-31" && lastRequest("payments").params.to === "2026-06-01");
ok("the dates are labelled as UTC", (await text()).includes("whole days in UTC"));

section("7. Subscriptions");
await tabLink("Subscriptions").click();
await hasText("Ada Obi");
{
  ok("the URL says subscriptions and the tab is current", params().tab === "subscriptions" && (await tabLink("Subscriptions").getAttribute("aria-current")) === "page");
  const body = await text();
  ok("the note: hand-activated accounts are not listed", body.includes("activated by hand") && body.includes("aren’t listed here"));
  ok("three rows with Active, Expired and Cancelled", (await rows("Subscriptions").count()) === 3 && body.includes("Active") && body.includes("Expired") && body.includes("Cancelled"));
  const expired = await rows("Subscriptions").filter({ hasText: "Bola Ade" }).innerText();
  ok("an expired plan shows its stored status when it differs", /stored status/i.test(expired) && expired.includes("active"), expired);
  ok("the amount and the last payment's ids", (await rows("Subscriptions").first().innerText()).includes("₦5,000") && body.includes("nh-fake-005") && body.includes("990005"));
  await page.getByLabel("Status").selectOption({ label: "Expired" });
  await until(async () => (await rows("Subscriptions").count()) === 1);
  ok("the Expired filter finds only the expired one", (await rows("Subscriptions").first().innerText()).includes("Bola Ade") && lastRequest("subscriptions").params.status === "expired");
}
await page.screenshot({ path: `${SHOTS}/billing-subscriptions.png` });

section("8. Refunds: who can be retried");
await tabLink("Refunds").click();
await hasText("Ada Obi");
{
  ok("five refunds", (await rows("Refunds").count()) === 5);
  const first = await rows("Refunds").filter({ hasText: "Ada Obi" }).innerText();
  ok("amount, reason, attempts, why it failed", first.includes("₦4,333.33") && first.includes("Cancellation") && first.includes("Could not reach paystack"), first);
  ok("the payment's reference and Paystack id, and how the amount was worked out", first.includes("nh-fake-005") && first.includes("990005") && first.includes("1 day used"));
  const processed = await rows("Refunds").filter({ hasText: "Chi Eze" }).innerText();
  ok("a processed refund shows Paystack's refund id and no Retry", processed.includes("rfp-4") && !processed.includes("Retry refund"));
  ok("a pending refund has no Retry", !(await rows("Refunds").filter({ hasText: "rfp-5" }).innerText()).includes("Retry refund"));
  ok("Retry shows ONLY on the three failed refunds", (await page.getByRole("button", { name: /^Retry refund/ }).count()) === 3);
  ok("each Retry button names its person", (await page.getByRole("button", { name: "Retry refund for Ada Obi" }).count()) === 1 && (await page.getByRole("button", { name: "Retry refund for a deleted account" }).count()) === 1);
}
await page.getByLabel("Reason").selectOption({ label: "Stale upgrade" });
await until(async () => lastRequest("refunds")?.params.reason === "stale_upgrade");
ok("the Reason filter is requested", lastRequest("refunds").params.reason === "stale_upgrade");
await page.getByRole("button", { name: "Clear filters" }).first().click();
await until(async () => (await rows("Refunds").count()) === 5);

section("9. A payment's refund badge opens that refund");
await tabLink("Payments").click();
await hasText("Payer 0");
await page.getByRole("link", { name: "See the refund for payment nh-fake-005" }).click();
await hasText("Ada Obi");
ok("it lands on Refunds, searched by the payment's reference", params().tab === "refunds" && params().q === "nh-fake-005" && (await page.getByLabel("Search refunds").inputValue()) === "nh-fake-005", JSON.stringify(params()));
await until(async () => (await rows("Refunds").count()) === 1);
ok("...showing that refund", (await rows("Refunds").count()) === 1);
await page.getByRole("button", { name: "Clear filters" }).first().click();
await until(async () => (await rows("Refunds").count()) === 5);

// ---------------------------------------------------------------------------------------------------------------------
section("10. Retrying a failed refund (the answers are made up here: nothing is sent anywhere)");
const dialog = () => page.getByRole("alertdialog");
const confirmBtn = () => dialog().getByRole("button", { name: "Send refund again", exact: true });
const dialogAlert = async () => (await dialog().getByRole("alert").allInnerTexts()).join(" ");
const closed = async () => { await dialog().waitFor({ state: "hidden", timeout: 5000 }).catch(() => {}); return (await dialog().count()) === 0; };
retry.posts.length = 0;
{
  await page.getByRole("button", { name: "Retry refund for Ada Obi" }).click();
  await dialog().waitFor();
  const d = await dialog().innerText();
  ok("the dialog names the person and the amount", d.includes("Ada Obi") && d.includes("₦4,333.33"), d);
  ok("it says the money goes back through Paystack", d.includes("through Paystack") && d.includes("nh-fake-005"));
  await dialog().getByRole("button", { name: "Cancel" }).click();
  ok("Cancel closes it and sends nothing", (await closed()) && retry.posts.length === 0);

  // a refusal from the server
  await page.getByRole("button", { name: "Retry refund for Ada Obi" }).click();
  await dialog().waitFor();
  retry.mode = "500";
  await confirmBtn().click();
  await until(async () => (await dialogAlert()).includes("Couldn't send that refund."));
  ok("a 500 keeps the dialog open with the server's message", (await dialog().isVisible()) && (await dialogAlert()).includes("Couldn't send that refund."), await dialogAlert());
  ok("exactly one request so far", retry.posts.length === 1, String(retry.posts.length));
  retry.mode = "409";
  await confirmBtn().click();
  await until(async () => (await dialogAlert()).includes("Only a failed refund can be retried."));
  ok("a 409 shows the server's own sentence", (await dialogAlert()).includes("Only a failed refund can be retried."), await dialogAlert());

  // Paystack refuses again: HTTP 200 with status "failed"
  retry.mode = "failed";
  const listCalls = log.filter((l) => l.tab === "refunds").length;
  await confirmBtn().click();
  await until(async () => (await dialogAlert()).includes("Paystack refused it again"));
  ok("a 'failed' answer does NOT close the dialog", await dialog().isVisible());
  ok("it says 'Paystack refused it again: <reason>' inside the dialog", (await dialogAlert()).includes("Paystack refused it again: Insufficient balance"), await dialogAlert());
  await sleep(500);
  ok("the list was asked again quietly", log.filter((l) => l.tab === "refunds").length > listCalls);
  ok("no success notice was shown", (await page.getByRole("status").filter({ hasText: /Refund (sent|requested)/ }).count()) === 0);
  ok("the Retry button is still on the row (still failed)", (await page.getByRole("button", { name: "Retry refund for Ada Obi" }).count()) === 1);
  await page.screenshot({ path: `${SHOTS}/billing-retry-refused.png` });

  // while it runs the dialog is locked and one click is one request
  retry.mode = "slow-pending";
  retry.posts.length = 0;
  await confirmBtn().click();
  await sleep(300);
  ok("the confirm button is disabled while it runs", await confirmBtn().isDisabled());
  ok("Cancel is disabled while it runs", await dialog().getByRole("button", { name: "Cancel" }).isDisabled());
  await page.keyboard.press("Escape");
  ok("Escape does not close it", await dialog().isVisible());
  await confirmBtn().click({ force: true, timeout: 500 }).catch(() => {});
  await until(async () => (await page.getByRole("status").filter({ hasText: "Refund requested." }).count()) > 0, 8000);
  ok("only one request was sent", retry.posts.length === 1 && retry.posts[0] === "rf1", JSON.stringify(retry.posts));
  ok("a 'pending' answer closes the dialog", await closed());
  const notice = page.getByRole("status").filter({ hasText: "Refund requested." });
  ok("...and says so on the page (role=status)", (await notice.count()) === 1 && (await notice.innerText()).includes("Ada Obi"));
  await until(async () => (await page.getByRole("button", { name: /^Retry refund/ }).count()) === 2);
  ok("the refreshed list no longer offers Retry for it", (await page.getByRole("button", { name: "Retry refund for Ada Obi" }).count()) === 0 && (await page.getByRole("button", { name: /^Retry refund/ }).count()) === 2);

  // processed
  retry.mode = "processed";
  await page.getByRole("button", { name: "Retry refund for Bola Ade" }).click();
  await dialog().waitFor();
  await confirmBtn().click();
  await until(async () => (await page.getByRole("status").filter({ hasText: "Refund sent." }).count()) > 0);
  ok("a 'processed' answer closes the dialog and says 'Refund sent.'", (await closed()) && (await page.getByRole("status").filter({ hasText: "Refund sent." }).count()) === 1);
  await page.getByRole("button", { name: "Dismiss" }).click();
  ok("the notice can be dismissed", (await page.getByRole("status").filter({ hasText: "Refund sent." }).count()) === 0);

  // a deleted account
  await page.getByRole("button", { name: "Retry refund for a deleted account" }).click();
  await dialog().waitFor();
  const gone = await dialog().innerText();
  ok("a deleted account is named as such, with no e-mail", gone.includes("deleted account") && gone.includes("₦2,500") && !gone.includes("@"), gone);
  await dialog().getByRole("button", { name: "Cancel" }).click();
  ok("...and Cancel sends nothing more", (await closed()) && retry.posts.length === 2, JSON.stringify(retry.posts));
}

section("11. Loading, errors and empty (never an empty list for a failure)");
{
  await go("/admin/billing?tab=payments", "Payer 0");
  mode.payments = "fail";
  await page.getByRole("button", { name: "Refresh" }).click();
  await hasText("Couldn't refresh payments");
  ok("a failed refresh keeps the rows and shows a banner with Retry", (await rows("Payments").count()) === 25 && (await appAlerts().count()) > 0 && (await page.getByRole("button", { name: "Retry" }).count()) === 1);
  mode.payments = "ok";
  await page.getByRole("button", { name: "Retry" }).click();
  await until(async () => !(await text()).includes("Couldn't refresh"));
  ok("Retry clears the banner", !(await text()).includes("Couldn't refresh") && (await rows("Payments").count()) === 25);

  mode.payments = "fail";
  await go("/admin/billing?tab=payments", "Couldn't load payments");
  const body = await text();
  ok("a failed first load says so, with Retry", body.includes("Couldn't load payments") && (await page.getByRole("button", { name: "Retry" }).count()) === 1);
  ok("...and is NOT shown as empty", !body.includes("No payments yet") && !body.includes("match these filters"));
  ok("...and is announced as an alert", (await appAlerts().count()) > 0);
  ok("the filters are still usable", (await page.getByLabel("Status").count()) === 1);
  await page.screenshot({ path: `${SHOTS}/billing-error.png` });
  mode.payments = "ok";
  await page.getByRole("button", { name: "Retry" }).click();
  await hasText("Payer 0");
  ok("Retry recovers", (await rows("Payments").count()) === 25 && !(await text()).includes("Couldn't load"));

  mode.payments = "slow";
  await page.getByLabel("Status").selectOption({ label: "Paid" });
  await sleep(400);
  ok("while the next page loads, a Loader shows and the pager is locked", (await text()).includes("Loading payments…") && (await page.getByRole("button", { name: "Next page" }).isDisabled()));
  mode.payments = "ok";
  await until(async () => !(await text()).includes("Loading payments…"), 8000);

  mode.payments = "empty";
  await go("/admin/billing?tab=payments", "No payments yet");
  ok("a real empty list says 'No payments yet' with no error", (await text()).includes("No payments yet") && (await appAlerts().count()) === 0);
  mode.payments = "ok";
  for (const [tab, label] of [["subscriptions", "Couldn't load subscriptions"], ["refunds", "Couldn't load refunds"]]) {
    mode[tab] = "fail";
    await go(`/admin/billing?tab=${tab}`, label);
    ok(`${tab}: a failed load says so`, (await text()).includes(label));
    mode[tab] = "ok";
  }
}

section("12. A phone");
await page.setViewportSize({ width: 390, height: 844 });
await go("/admin/billing?tab=refunds", "Ada Obi");
{
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  ok("refunds: the page is no wider than the screen", overflow <= 1, String(overflow));
  await go("/admin/billing?tab=payments", "Payer 0");
  const overflow2 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  ok("payments: the page is no wider than the screen", overflow2 <= 1, String(overflow2));
  ok("the three tabs are reachable", (await page.getByRole("navigation", { name: "Billing sections" }).getByRole("link").count()) === 3);
  await page.screenshot({ path: `${SHOTS}/billing-mobile.png` });
}

section("13. Nothing left the machine and nothing unplanned was asked");
ok("every billing request was one of the three known GETs", unexpected.length === 0, unexpected.join(", "));
ok("no request to any host but localhost was attempted", nonLocal.length === 0, [...new Set(nonLocal)].join(", "));
ok("retry was only ever POSTed to our made-up answer for refund ids that exist", retry.posts.every((id) => refunds.some((r) => r.id === id)));
ok("no uncaught page errors", errors.length === 0, errors.slice(0, 3).join(" | "));

await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
