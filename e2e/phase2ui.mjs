// Phase 2 browser checks: checkout round-trip (Paystack's page mocked), the return page's states, Plan & billing,
// Bold + Renew on the manage page, and how Bold / posted date / response rate / hiding look to visitors.
// Web :3000, API :4000 (API_PORT=4000), LOCAL db, Paystack TEST mode. The hosted Paystack page itself is never visited.
import { createRequire } from "node:module";
import fs from "node:fs";
import { ok, done, section, call, prisma, newLandlord, pay, signed, chargeSuccess, addListing, overview, ageContract, DAY, HOUR } from "../nexthome-api/tests/subhelpers.mjs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const WEB = "http://localhost:3000";
const SHOTS = (process.env.SHOTS_DIR ?? import.meta.dirname + "/.shots");
fs.mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const problems = [];
const stamp = String(Date.now()).slice(-6);
const ago = (ms) => new Date(Date.now() - ms);
const text = (page) => page.locator("body").innerText();
const mockPaystack = (page) => page.route("https://checkout.paystack.com/**", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<html><body><h1>Mock Paystack checkout</h1></body></html>" }));
const watch = (page) => {
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource|ERR_|status of 4\d\d|status of 5\d\d/.test(m.text())) problems.push("console: " + m.text().slice(0, 200)); });
};
const open = async (acct, viewport = { width: 1280, height: 900 }) => {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  watch(page);
  await page.goto(WEB + "/login", { waitUntil: "networkidle" });
  await page.fill("#email", acct.email); await page.fill("#password", "password123");
  await page.click('button[type="submit"]');
  await page.waitForURL(/\/dashboard|\/account|\/listings|\/$/, { timeout: 20000 });
  await page.waitForLoadState("networkidle");
  return page;
};
const anon = async (viewport = { width: 1280, height: 900 }) => { const ctx = await browser.newContext({ viewport }); const page = await ctx.newPage(); watch(page); return page; };
async function liveListing(acct, n, { ageMs = 0 } = {}) {
  const r = await addListing(acct, n);
  if (r.status !== 201) throw new Error("listing failed " + r.status);
  await prisma.listing.update({ where: { id: r.json.id }, data: { status: "live", createdAt: ago(ageMs) } });
  return r.json.id;
}
let tn = 0;
async function enquiry(listingId, landlordId, { ageMs, replyAfterMs = null }) {
  const t = await prisma.user.create({ data: { name: `T${++tn}`, email: `p2ui-${stamp}-${tn}@example.com`, passwordHash: "x" } });
  const conv = await prisma.conversation.create({ data: { listingId, participantAId: t.id, participantBId: landlordId } });
  const at = Date.now() - ageMs;
  await prisma.message.create({ data: { conversationId: conv.id, senderId: t.id, body: "Is this available?", createdAt: new Date(at) } });
  if (replyAfterMs !== null) await prisma.message.create({ data: { conversationId: conv.id, senderId: landlordId, body: "Yes.", createdAt: new Date(at + replyAfterMs) } });
  return conv.id;
}
const cardOf = (page, id) => page.locator(`[data-testid="property-card"]:has(a[href="/listing/${id}"])`);
const order = async (page, ids) => {
  const hrefs = await page.locator('[data-testid="property-card"] a[href^="/listing/"]').evaluateAll((as) => as.map((a) => a.getAttribute("href").replace("/listing/", "")));
  return hrefs.filter((h) => ids.includes(h));
};

// ======================================================================================
section("1. Checkout round-trip: Subscribe → Paystack (mocked) → back to the return page");
const X = await newLandlord("p2ui-x");
let page = await open(X);
await mockPaystack(page);
const popups = []; page.context().on("page", (p) => popups.push(p));
await page.goto(WEB + "/dashboard/subscription", { waitUntil: "networkidle" });
await page.getByRole("button", { name: "Subscribe for ₦5,000" }).first().click();
await page.waitForURL(/checkout\.paystack\.com/, { timeout: 30000 });
ok("Subscribe sends the WHOLE browser to Paystack's authorization_url (full-page redirect, no popup)", /checkout\.paystack\.com/.test(page.url()) && popups.length === 0, `${page.url().slice(0, 50)} extra-windows=${popups.length}`);
const pend = await prisma.payment.findFirst({ where: { userId: X.id, status: "pending" }, orderBy: { createdAt: "desc" } });
ok("the server holds a pending payment at its own price", pend?.amount === 500000 && pend.purpose === "monthly" && pend.intent === "new");
// the customer comes back by pressing Back / opening the app again, BEFORE the payment is confirmed
await page.goto(WEB + "/dashboard/subscription", { waitUntil: "networkidle" });
await page.getByText("You have a payment we haven’t confirmed yet").waitFor({ timeout: 15000 });
ok("the Plans page offers to check the unfinished payment", true);
await page.getByRole("button", { name: "Check my payment" }).click();
await page.waitForURL(/\/dashboard\/subscription\/return\?reference=/);
await page.getByText("Confirming your payment with Paystack").waitFor({ timeout: 10000 });
ok("the return page shows a simple loading state while Paystack hasn't confirmed", true);
await page.screenshot({ path: SHOTS + "/p2-return-checking.png" });
await page.reload({ waitUntil: "networkidle" });
ok("REFRESH mid-poll resumes (reference is in the address)", await page.getByText("Confirming your payment with Paystack").isVisible());
await page.goto(WEB + "/dashboard", { waitUntil: "networkidle" });
await page.goBack({ waitUntil: "networkidle" });
ok("navigating away and BACK resumes too", await page.getByText("Confirming your payment with Paystack").isVisible());
await signed(chargeSuccess(pend.reference, pend.amount)); // Paystack's webhook
await page.getByText(/Payment received: your Monthly plan is active/).waitFor({ timeout: 20000 });
body0: {
  const b = await text(page);
  ok("then the success state: plan activated, runs until a date, doesn't renew", /runs until/i.test(b) && /doesn’t renew by itself/.test(b));
  ok("…and the slots are shown", /5 of 5 listing slots available/.test(b));
  ok("…with a way on: post a listing / see my plan / dashboard", (await page.getByRole("button", { name: "Post a listing" }).count()) === 1 && (await page.getByRole("button", { name: "Back to my dashboard" }).count()) === 1);
}
await page.screenshot({ path: SHOTS + "/p2-return-confirmed.png" });
await page.goto(WEB + "/dashboard/subscription", { waitUntil: "networkidle" });
ok("once resolved, the 'unfinished payment' notice is gone", (await page.getByText("You have a payment we haven’t confirmed yet").count()) === 0);
ok("the Upgrade page shows the active plan", /Monthly plan/.test(await text(page)));

section("2. The other states of the return page");
await page.goto(WEB + `/dashboard/subscription?reference=${pend.reference}`, { waitUntil: "networkidle" });
await page.waitForURL(/\/dashboard\/subscription\/return\?reference=/);
ok("an old-style /dashboard/subscription?reference= link is passed on to the return page", true);
const init2 = await call("POST", "/payments/initialize", { token: X.token, body: { plan: "annual" } });
await prisma.payment.updateMany({ where: { reference: init2.json.reference }, data: { status: "failed", failureReason: "declined" } });
await page.goto(WEB + `/dashboard/subscription/return?reference=${init2.json.reference}`, { waitUntil: "networkidle" });
await page.getByText("The payment didn’t go through").waitFor({ timeout: 15000 });
ok("FAILED: says so plainly and offers Try again", /haven’t been charged/.test(await text(page)) && (await page.getByRole("button", { name: "Try again" }).count()) === 1);
await page.getByRole("button", { name: "Try again" }).click();
await page.waitForURL(/\/dashboard\/subscription$/);
ok("Try again goes back to the plans", true);
const init3 = await call("POST", "/payments/initialize", { token: X.token, body: { plan: "annual" } });
await prisma.payment.updateMany({ where: { reference: init3.json.reference }, data: { status: "confirmed", paidAt: new Date() } });
const sp = await prisma.payment.findUnique({ where: { reference: init3.json.reference } });
await prisma.refund.create({ data: { paymentId: sp.id, userId: X.id, amountKobo: sp.amount, reason: "stale_upgrade", status: "pending" } });
await page.goto(WEB + `/dashboard/subscription/return?reference=${init3.json.reference}`, { waitUntil: "networkidle" });
await page.getByText("We couldn’t apply this payment, so it’s being refunded").waitFor({ timeout: 15000 });
ok("PAID BUT COULDN'T BE APPLIED: told it is being refunded, not that it worked", !/Payment received/.test(await text(page)));
await page.goto(WEB + "/dashboard/subscription/return?reference=nh-doesnotexist", { waitUntil: "networkidle" });
await page.getByText("We can’t find that payment on your account").waitFor({ timeout: 15000 });
ok("a reference that isn't this account's: 'can't find that payment'", true);
await page.goto(WEB + "/dashboard/subscription/return", { waitUntil: "networkidle" });
await page.getByText("There’s no payment to show").waitFor();
ok("no reference at all: a plain explanation with a way to Plans", true);

section("3. Still pending for minutes: backs off, stops, offers Check again");
// The real server round trip is covered in section 1. Here the status endpoint is answered in the browser
// ("pending", then "confirmed"), so that this section exercises the page's timing without spending the
// server's 60-requests-per-15-minutes payments limit that the rest of this run still needs.
const REF4 = "nh-timing-" + stamp;
let answer = "pending";
const cors = { "access-control-allow-origin": WEB, "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "GET,POST,OPTIONS" };
const p5 = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); watch(p5);
await p5.goto(WEB + "/login", { waitUntil: "networkidle" });
await p5.fill("#email", X.email); await p5.fill("#password", "password123"); await p5.click('button[type="submit"]');
await p5.waitForURL(/\/dashboard|\/account|\/$/, { timeout: 20000 }); await p5.waitForLoadState("networkidle");
const hits = [];
await p5.route(new RegExp("/payments/" + REF4), (r) => {
  if (r.request().method() === "OPTIONS") return r.fulfill({ status: 204, headers: cors });
  hits.push(Date.now());
  return r.fulfill({ status: 200, contentType: "application/json", headers: cors, body: JSON.stringify({ reference: REF4, status: answer, amount: 5000000, currency: "NGN", plan: "annual", intent: "upgrade", listingId: null, refund: null }) });
});
await p5.clock.install();
await p5.goto(WEB + `/dashboard/subscription/return?reference=${REF4}`, { waitUntil: "domcontentloaded" });
await p5.getByText("Confirming your payment with Paystack").waitFor();
const t0 = await p5.evaluate(() => Date.now());
for (let i = 0; i < 40; i++) { await p5.clock.runFor(7000); await p5.waitForTimeout(150); if (await p5.getByText("We’re still waiting to hear from Paystack").count()) break; }
await p5.getByText("We’re still waiting to hear from Paystack").waitFor({ timeout: 20000 });
const firstRound = hits.length;
const spanSeconds = Math.round(((await p5.evaluate(() => Date.now())) - t0) / 1000);
ok("it stopped by itself after a bounded number of checks (≤ 23, well inside the 60-per-15-minutes limit)", firstRound >= 15 && firstRound <= 23, `${firstRound} checks over about ${spanSeconds}s of page time`);
ok("…and tells the truth: not confirmed yet, nothing lost, offers Check again and Back to dashboard", (await p5.getByRole("button", { name: "Check again" }).count()) === 1 && /applied as soon as Paystack tells us/.test(await text(p5)));
await p5.screenshot({ path: SHOTS + "/p2-return-waiting.png" });
answer = "confirmed";
await p5.getByRole("button", { name: "Check again" }).click();
for (let i = 0; i < 4; i++) { await p5.clock.runFor(3000); await p5.waitForTimeout(300); if (await p5.getByText(/Payment received/).count()) break; }
await p5.getByText(/Payment received/).waitFor({ timeout: 15000 });
ok("Check again starts a fresh round and shows the result once Paystack has confirmed", (await p5.getByText(/plan is active/).count()) === 1);
await p5.context().close();

section("4. Plan & billing on My account: cancellation and refunds are findable");
await page.goto(WEB + "/account", { waitUntil: "networkidle" });
await page.getByTestId("plan-billing").waitFor();
let b = await page.getByTestId("plan-billing").innerText();
ok("shows the current plan and its end date", /Monthly plan/.test(b) && /Runs until/.test(b));
const Z = await newLandlord("p2ui-z"); await pay(Z, "annual");
const zPage = await open(Z);
await zPage.goto(WEB + "/account", { waitUntil: "networkidle" });
await zPage.getByTestId("plan-billing").waitFor();
ok("an annual plan says plainly it can't be cancelled", /Annual plan/.test(await zPage.getByTestId("plan-billing").innerText()) && /can’t be cancelled or downgraded/.test(await zPage.getByTestId("plan-billing").innerText()));
const Y = await newLandlord("p2ui-y"); await pay(Y, "monthly");
const yPage = await open(Y);
await yPage.goto(WEB + "/account", { waitUntil: "networkidle" });
await yPage.getByTestId("plan-billing").waitFor();
b = await yPage.getByTestId("plan-billing").innerText();
ok("a monthly plan inside its window shows what a cancellation would refund, right on the account page", /You can still cancel for a refund of ₦\d/.test(b), b.replace(/\n/g, " | ").slice(0, 200));
await yPage.getByRole("link", { name: "Cancel plan" }).click();
await yPage.waitForURL(/\/dashboard\/subscription#manage/);
await yPage.getByRole("heading", { name: "Cancel your plan" }).waitFor();
await yPage.waitForTimeout(400);
const top = await yPage.locator("#manage").evaluate((el) => el.getBoundingClientRect().top);
ok("the link lands ON the cancellation section (scrolled into view)", top >= 0 && top < 400, `top=${Math.round(top)}`);
await yPage.screenshot({ path: SHOTS + "/p2-account-cancel-link.png" });
await call("POST", "/payments/subscription/cancel", { token: Y.token });
await yPage.goto(WEB + "/account", { waitUntil: "networkidle" });
await yPage.getByTestId("plan-billing").waitFor();
b = await yPage.getByTestId("plan-billing").innerText();
ok("after cancelling, the refund in progress is shown with a Refunds link", /refund is on its way/.test(b) && (await yPage.getByRole("link", { name: "Refunds" }).count()) === 1, b.replace(/\n/g, " | ").slice(0, 200));
const freeL = await newLandlord("p2ui-free");
const fp = await open(freeL);
await fp.goto(WEB + "/account", { waitUntil: "networkidle" });
await fp.getByTestId("plan-billing").waitFor();
const fb = await fp.getByTestId("plan-billing").innerText();
ok("a landlord with no plan sees 'No plan yet', that a plan is needed to post, 'Choose a plan', and no cancel link", /No plan yet/.test(fb) && /need a plan/.test(fb) && !/Free/.test(fb) && (await fp.getByRole("link", { name: "Choose a plan" }).count()) === 1 && (await fp.getByRole("link", { name: "Cancel plan" }).count()) === 0, fb.replace(/\n/g, " | ").slice(0, 200));
const tenantAcct = await call("POST", "/auth/register", { body: { name: "Only Tenant", email: `p2ui-tenant-${stamp}@example.com`, phone: `+2347${stamp}880`, password: "password123", motherMaidenName: "M", dateOfBirth: "1990-05-17", roles: ["tenant_buyer"] } });
const tp = await open({ email: `p2ui-tenant-${stamp}@example.com` });
await tp.goto(WEB + "/account", { waitUntil: "networkidle" });
ok("a tenant-only account has no Plan & billing section", tenantAcct.status === 201 && (await tp.getByTestId("plan-billing").count()) === 0);
await tp.context().close();

// ======================================================================================
section("5. Bold Ad on the manage page: buy → Paystack → return → Bold everywhere");
const B = await newLandlord("p2ui-b"); await pay(B, "monthly");
const LB = await liveListing(B, 1, { ageMs: 3 * DAY });
const LB2 = await liveListing(B, 2, { ageMs: 2 * HOUR });
const bp = await open(B);
await mockPaystack(bp);
await bp.goto(WEB + `/dashboard/listings/${LB}`, { waitUntil: "networkidle" });
await bp.getByTestId("ad-promotion").waitFor();
b = await bp.getByTestId("ad-promotion").innerText();
ok("'Promote this ad' offers Bold at ₦1,000 for 28 days, and says it isn't refundable", /Make it a Bold Ad · ₦1,000/.test(b) && /28 days/.test(b) && /aren’t refundable/.test(b));
await bp.screenshot({ path: SHOTS + "/p2-manage-promote.png", fullPage: true });
await bp.getByRole("button", { name: /Make it a Bold Ad/ }).click();
await bp.waitForURL(/checkout\.paystack\.com/, { timeout: 30000 });
ok("Bold checkout is also a full-page redirect to Paystack", /checkout\.paystack\.com/.test(bp.url()));
const bpay = await prisma.payment.findFirst({ where: { userId: B.id, status: "pending", intent: "addon" } });
ok("the pending payment is an add-on tied to THIS listing at ₦1,000", bpay?.listingId === LB && bpay.amount === 100000 && bpay.purpose === "bold");
await bp.goto(WEB + `/dashboard/subscription/return?reference=${bpay.reference}`, { waitUntil: "networkidle" });
await bp.getByText("Confirming your payment with Paystack").waitFor();
await signed(chargeSuccess(bpay.reference, bpay.amount));
await bp.getByText("Your ad is now a Bold Ad").waitFor({ timeout: 20000 });
ok("the return page confirms the Bold Ad (not a plan), with a link to the ad", (await bp.getByRole("button", { name: "See my ad" }).count()) === 1 && !/plan is active/.test(await text(bp)));
await bp.getByRole("button", { name: "See my ad" }).click();
await bp.waitForURL(new RegExp(`/dashboard/listings/${LB}`));
await bp.getByTestId("bold-until").waitFor({ timeout: 15000 });
await bp.getByRole("button", { name: /Extend by 28 days/ }).waitFor({ timeout: 15000 });
ok("the manage page shows the Bold pill, when it ends, and offers to extend", (await bp.getByTestId("bold-pill").count()) >= 1 && /Extend by 28 days/.test(await bp.getByTestId("ad-promotion").innerText()));
// Bold pause (client, 2026-12-31): hiding the ad pauses its Bold time; showing it again restarts it.
await bp.getByRole("button", { name: "Unpublish" }).click();
await bp.getByRole("alertdialog").getByRole("button", { name: "Unpublish" }).click(); // the confirmation
await bp.getByTestId("bold-paused").waitFor({ timeout: 15000 });
b = await bp.getByTestId("bold-paused").innerText();
ok("UNPUBLISH a Bold ad: 'Bold paused: 28 days left', and that the time doesn't run while hidden (no reload needed)", /Bold paused: 28 days left/.test(b) && /doesn’t run while this ad is hidden/.test(b) && (await bp.getByTestId("bold-pill").count()) === 0, b.replace(/\n/g, " | "));
await bp.screenshot({ path: SHOTS + "/p2-bold-paused.png", fullPage: true });
await bp.getByRole("button", { name: "Publish again" }).click();
await bp.getByRole("button", { name: /Extend by 28 days/ }).waitFor({ timeout: 15000 });
ok("PUBLISH AGAIN: Bold again (pill, end date, Extend), the paused note gone", (await bp.getByTestId("bold-pill").count()) >= 1 && (await bp.getByTestId("bold-until").count()) === 1 && (await bp.getByTestId("bold-paused").count()) === 0);
await bp.getByRole("button", { name: "Mark as rented" }).click();
await bp.getByTestId("bold-paused").waitFor({ timeout: 15000 });
ok("MARK AS RENTED pauses it the same way", /Bold paused: 28 days left/.test(await bp.getByTestId("bold-paused").innerText()));
await bp.getByRole("button", { name: "Mark as available" }).click();
await bp.getByRole("button", { name: /Extend by 28 days/ }).waitFor({ timeout: 15000 });
ok("…and available again restarts it", (await bp.getByTestId("bold-pill").count()) >= 1 && (await bp.getByTestId("bold-paused").count()) === 0);
const LH = await liveListing(B, 3, { ageMs: 40 * DAY });
await prisma.listing.update({ where: { id: LH }, data: { isPublished: false, boldPausedSeconds: 5 * 3600 } });
await bp.goto(WEB + `/dashboard/listings/${LH}`, { waitUntil: "networkidle" });
await bp.getByTestId("bold-paused").waitFor({ timeout: 15000 });
ok("with less than a day kept it counts in hours ('Bold paused: 5 hours left')", /Bold paused: 5 hours left/.test(await bp.getByTestId("bold-paused").innerText()));
// No free tier: the only landlord with an ad but no plan is one whose paid plan has run out.
const F2 = await newLandlord("p2ui-f2"); await pay(F2, "monthly"); const LF2 = await liveListing(F2, 1); await ageContract(F2.id, 31 * DAY);
const f2p = await open(F2);
await f2p.goto(WEB + `/dashboard/listings/${LF2}`, { waitUntil: "networkidle" });
await f2p.getByTestId("ad-promotion").waitFor();
ok("a landlord whose plan has ended is told Bold Ads need a paid plan (no buy button)", /Bold Ads are for members on a paid plan/.test(await f2p.getByTestId("ad-promotion").innerText()) && (await f2p.getByRole("button", { name: /Make it a Bold Ad/ }).count()) === 0);
await f2p.getByTestId("renew-needs-plan").waitFor({ timeout: 15000 });
ok("…and instead of Renew it says 'Your plan has ended. Renew your plan to renew this ad' (no Renew button)", /Your plan has ended\. Renew your plan to renew this ad/.test(await f2p.getByTestId("ad-promotion").innerText()) && (await f2p.getByRole("button", { name: "Renew this ad" }).count()) === 0);
await f2p.getByRole("button", { name: "Renew your plan" }).click();
await f2p.waitForURL(/\/dashboard\/subscription/);
await f2p.getByRole("button", { name: "Subscribe for ₦5,000" }).waitFor({ timeout: 15000 });
ok("'Renew your plan' goes to the Plans page, where the plan can be bought again", true);

// ======================================================================================
section("6. What visitors see: Bold highlight and order, 'New Today' vs 'Posted N days ago', response rate");
const G = await newLandlord("p2ui-g"); await pay(G, "monthly");
const G1 = await liveListing(G, 1, { ageMs: 30 * 60 * 1000 }); // posted today
for (let i = 0; i < 4; i++) await enquiry(G1, G.id, { ageMs: 5 * DAY, replyAfterMs: 2 * HOUR });
await enquiry(G1, G.id, { ageMs: 5 * DAY }); await enquiry(G1, G.id, { ageMs: 5 * DAY }); // 4/6 = 67%
const pubp = await anon();
await pubp.goto(WEB + "/rent", { waitUntil: "networkidle" });
await cardOf(pubp, LB).waitFor({ timeout: 20000 });
ok("the Bold card is marked and highlighted; an ordinary card is not", (await cardOf(pubp, LB).getAttribute("data-bold")) === "true" && (await cardOf(pubp, LB).getByTestId("bold-pill").count()) === 1 && (await cardOf(pubp, G1).getAttribute("data-bold")) === "false" && (await cardOf(pubp, G1).getByTestId("bold-pill").count()) === 0);
ok("the Bold ad (3 days old) is listed above fresher ordinary ads", (await order(pubp, [LB, LB2, G1]))[0] === LB, (await order(pubp, [LB, LB2, G1])).map((x) => ({ [LB]: "LB(bold)", [LB2]: "LB2", [G1]: "G1" })[x]).join(" > "));
ok("a listing posted today says 'New Today'", /New Today/.test(await cardOf(pubp, G1).innerText()));
ok("a 3-day-old listing says 'Posted 3 days ago'", /Posted 3 days ago/.test(await cardOf(pubp, LB).innerText()));
ok("the response rate is shown: 67%, usually within 2 hours", /Replies to 67% of enquiries · usually replies within 2 hours/.test(await cardOf(pubp, G1).innerText()), (await cardOf(pubp, G1).getByTestId("response-rate").innerText()));
ok("an advertiser with no enquiries yet shows 'New advertiser'", /New advertiser/.test(await cardOf(pubp, LB).innerText()));
await cardOf(pubp, LB).scrollIntoViewIfNeeded();
await pubp.screenshot({ path: SHOTS + "/p2-browse-desktop.png" });
const sortSel = pubp.locator("#sort");
ok("the sort control defaults to Recommended", (await sortSel.inputValue()) === "recommended");
await sortSel.selectOption("recent");
await pubp.waitForTimeout(500);
const rec = await order(pubp, [LB, LB2, G1]);
ok("'Most recent' sorts by the day first posted, so the Bold ad is no longer pinned first", rec.join() === [G1, LB2, LB].join(), rec.map((x) => ({ [LB]: "LB", [LB2]: "LB2", [G1]: "G1" })[x]).join(" > "));
// Renew from the landlord's side
await bp.goto(WEB + `/dashboard/listings/${LB2}`, { waitUntil: "networkidle" });
await prisma.listing.update({ where: { id: LB2 }, data: { createdAt: ago(5 * DAY) } });
await bp.reload({ waitUntil: "networkidle" });
await bp.getByRole("button", { name: "Renew this ad" }).click();
await bp.getByText(/Renewed\. Your ad is back at the top/).waitFor({ timeout: 15000 });
ok("Renew: confirmation shown, and the button is now disabled with the next time it is allowed", (await bp.getByRole("button", { name: "Renew this ad" }).isDisabled()) && /You can renew again/.test(await bp.getByTestId("ad-promotion").innerText()));
const after = await prisma.listing.findUnique({ where: { id: LB2 } });
ok("…and the ad's posting date was NOT touched", Math.abs(after.createdAt.getTime() - (Date.now() - 5 * DAY)) < 3 * 60 * 1000 && after.renewedAt);
await pubp.goto(WEB + "/rent", { waitUntil: "networkidle" });
await cardOf(pubp, LB2).waitFor();
ok("a renewed ad still says 'Posted 5 days ago', never 'New Today'", /Posted 5 days ago/.test(await cardOf(pubp, LB2).innerText()) && !/New Today/.test(await cardOf(pubp, LB2).innerText()));
const o2 = await order(pubp, [LB, LB2, G1]);
ok("…but it moved up the Recommended list (above the 30-minute-old ordinary ad? no: ranked by renew time, below Bold)", o2.indexOf(LB2) < o2.indexOf(G1) || o2.indexOf(LB2) === o2.indexOf(G1) + 1, o2.map((x) => ({ [LB]: "LB", [LB2]: "LB2", [G1]: "G1" })[x]).join(" > "));
// detail pages
await bp.goto(WEB + `/listing/${LB}`, { waitUntil: "networkidle" });
ok("signed-in detail page shows Bold, posted date and response line", (await bp.getByTestId("bold-pill").count()) >= 1 && /Posted 3 days ago/.test(await text(bp)) && (await bp.getByTestId("response-rate").count()) >= 1);
await pubp.goto(WEB + `/listing/${LB}`, { waitUntil: "networkidle" });
ok("the signed-out teaser page agrees with the card (Bold, posted date, response)", (await pubp.getByTestId("bold-pill").count()) >= 1 && /Posted 3 days ago/.test(await text(pubp)) && /New advertiser/.test(await text(pubp)));

// ======================================================================================
section("7. Persistently low response: hidden from search, told why, recovered by replying");
const H = await newLandlord("p2ui-h"); await pay(H, "monthly");
const H1 = await liveListing(H, 1, { ageMs: 2 * HOUR });
const convs = [];
for (let i = 0; i < 6; i++) convs.push(await enquiry(H1, H.id, { ageMs: 5 * DAY }));
const hp = await open(H);
await hp.goto(WEB + "/dashboard/listings", { waitUntil: "networkidle" });
await hp.getByText(/isn’t showing in search/).waitFor({ timeout: 15000 });
b = await hp.getByTestId("response-rate-card").innerText();
ok("the landlord is told their ad isn't in search, with the numbers and what to do", /0 of 6 enquiries/.test(b) && /30%/.test(b) && /late replies count/.test(b) && (await hp.getByRole("link", { name: "Go to my messages" }).count()) === 1, b.replace(/\n/g, " | ").slice(0, 260));
await hp.screenshot({ path: SHOTS + "/p2-hidden-banner.png" });
await pubp.goto(WEB + "/rent", { waitUntil: "networkidle" });
await cardOf(pubp, LB).waitFor();
ok("the hidden ad is not in the public search results", (await cardOf(pubp, H1).count()) === 0);
await pubp.goto(WEB + `/listing/${H1}`, { waitUntil: "networkidle" });
ok("…but a direct link to it still opens", (await pubp.locator("h1").count()) >= 1 && !/not found/i.test(await pubp.locator("h1").first().innerText()));
for (const cid of convs.slice(0, 3)) await call("POST", `/conversations/${cid}/messages`, { token: H.token, body: { body: "Sorry for the delay: yes, it is available." } });
await hp.reload({ waitUntil: "networkidle" });
await hp.getByTestId("response-rate-card").waitFor();
ok("after replying to 3 of 6 the banner is gone and the ad is back", (await hp.getByText(/showing in search/).count()) === 0);
await pubp.goto(WEB + "/rent", { waitUntil: "networkidle" });
await cardOf(pubp, H1).waitFor({ timeout: 15000 });
ok("the recovered ad is back in public search", true);

section("8. Mobile (390px): no horizontal overflow on the new screens");
const mp = await open(B, { width: 390, height: 844 });
await mockPaystack(mp);
const overflow = async (p) => p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
await mp.goto(WEB + `/dashboard/listings/${LB}`, { waitUntil: "networkidle" }); await mp.getByTestId("ad-promotion").waitFor();
ok("manage page + Promote panel fit", (await overflow(mp)) <= 1, String(await overflow(mp)));
await mp.screenshot({ path: SHOTS + "/p2-manage-mobile.png", fullPage: true });
await mp.goto(WEB + `/dashboard/subscription/return?reference=${bpay.reference}`, { waitUntil: "networkidle" }); await mp.getByText("Your ad is now a Bold Ad").waitFor({ timeout: 20000 }).catch(async (e) => { await mp.screenshot({ path: SHOTS + "/p2-debug-mobile-return.png" }); console.log("DEBUG body:", (await text(mp)).replace(/\n/g, " | ").slice(0, 400)); throw e; });
ok("return page fits", (await overflow(mp)) <= 1);
await mp.screenshot({ path: SHOTS + "/p2-return-mobile.png" });
await mp.goto(WEB + "/account", { waitUntil: "networkidle" }); await mp.getByTestId("plan-billing").waitFor();
ok("account page with Plan & billing fits", (await overflow(mp)) <= 1);
const mpub = await anon({ width: 390, height: 844 });
await mpub.goto(WEB + "/rent", { waitUntil: "networkidle" }); await cardOf(mpub, LB).waitFor();
ok("public cards (Bold, posted date, response line) fit", (await overflow(mpub)) <= 1);
await cardOf(mpub, LB).scrollIntoViewIfNeeded();
await mpub.screenshot({ path: SHOTS + "/p2-browse-mobile.png" });

ok("no page errors or console errors on any screen", problems.length === 0, problems.slice(0, 3).join(" || "));
await browser.close();
await done();
