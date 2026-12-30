// Browser check of the Upgrade page and its entry points. Web :3000, API :4000 (API_PORT=4000), LOCAL db, Paystack TEST mode.
import { createRequire } from "node:module";
import fs from "node:fs";
import { ok, done, section, call, prisma, newLandlord, compLandlord, pay, signed, chargeSuccess, subOf, addListing } from "../nexthome-api/tests/subhelpers.mjs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const WEB = "http://localhost:3000";
const SHOTS = (process.env.SHOTS_DIR ?? import.meta.dirname + "/.shots");
fs.mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const problems = [];
const open = async (acct, viewport = { width: 1280, height: 900 }) => {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/favicon|Failed to load resource/.test(m.text())) problems.push("console: " + m.text().slice(0, 160)); });
  await page.goto(WEB + "/login", { waitUntil: "networkidle" });
  await page.fill("#email", acct.email); await page.fill("#password", "password123");
  await page.click('button[type="submit"]');
  await page.waitForURL(/\/dashboard|\/account|\/listings|\/$/, { timeout: 20000 });
  await page.waitForLoadState("networkidle");
  return page;
};
const text = (page) => page.locator("body").innerText();

section("1. My account → Choose a plan (landlord with no plan: there is no free tier)");
const x = await newLandlord("ui1");
let page = await open(x);
await page.goto(WEB + "/account", { waitUntil: "networkidle" });
let body = await text(page);
ok("My account shows the landlord with No plan and a 'Choose a plan' button (no 'Free plan' anywhere)", /No plan/.test(body) && !/Free plan/.test(body) && (await page.getByRole("button", { name: "Choose a plan" }).count()) === 1);
await page.getByRole("button", { name: "Choose a plan" }).click();
await page.waitForURL(/\/dashboard\/subscription/);
await page.getByRole("heading", { name: "Upgrade your plan" }).waitFor();
await page.getByText("No plan yet").waitFor();
body = await text(page);
ok("the plans page: No plan yet, a plan is needed to post, ONLY monthly ₦5,000 and annual ₦50,000 with 5 slots", /You need a plan before you can post a listing/.test(body) && /₦5,000/.test(body) && /₦50,000/.test(body) && (body.match(/5 listing slots/g) ?? []).length === 2);
ok("no Free plan card, no ₦0 price, no slot meter for an account with no plan", !/₦0\b/.test(body) && !/Free plan|Your current plan/.test(body) && !/of 0 used/.test(body));
ok("Subscribe buttons show the price; there is no cancel section for a free account", (await page.getByRole("button", { name: "Subscribe for ₦5,000" }).count()) === 1 && (await page.getByRole("button", { name: "Subscribe for ₦50,000" }).count()) === 1 && !/Cancel your plan/.test(body));
const mail = await page.getByRole("link", { name: /admin@next-homeservices.com/ }).getAttribute("href");
ok("Branded Ads / Managed Service is a plain Contact-us mailto link", mail?.startsWith("mailto:admin@next-homeservices.com"));
await page.screenshot({ path: SHOTS + "/sub-free-desktop.png", fullPage: true });

section("2. Subscribe → Paystack");
const navs = [];
page.on("request", (r) => { if (r.isNavigationRequest()) navs.push(r.url()); });
await page.getByRole("button", { name: "Subscribe for ₦5,000" }).click();
await page.waitForURL(/paystack/, { timeout: 30000 }).catch(() => {});
ok("the browser is sent to Paystack's hosted checkout", /paystack/.test(page.url()) || navs.some((u) => /paystack/.test(u)), page.url().slice(0, 60));
const pending = await prisma.payment.findFirst({ where: { userId: x.id, status: "pending" }, orderBy: { createdAt: "desc" } });
ok("a pending payment at the SERVER's price exists", pending?.amount === 500000 && pending.purpose === "monthly");

section("3. Back from Paystack: confirmed, active plan, cancel breakdown");
await signed(chargeSuccess(pending.reference, pending.amount)); // what Paystack's webhook would do
// The return page keeps polling the payment status, so "networkidle" can time out on a slow runner; the next line waits for the real signal.
await page.goto(WEB + `/dashboard/subscription?reference=${pending.reference}`, { waitUntil: "domcontentloaded" });
await page.getByText(/Payment received/).waitFor({ timeout: 20000 });
ok("(phase 2) the old ?reference= link is passed on to the new return page", /\/dashboard\/subscription\/return\?reference=/.test(page.url()));
await page.goto(WEB + "/dashboard/subscription", { waitUntil: "networkidle" });
await page.getByRole("heading", { name: "Cancel your plan" }).waitFor({ timeout: 15000 });
body = await text(page);
ok("'Payment received' banner and the Monthly plan with its end date", /Monthly plan/.test(body) && /Runs until/.test(body));
ok("the plans page address has no reference", !/reference=/.test(page.url()));
ok("allowance now 0 of 5", /0 of 5 used/.test(body));
ok("Annual shows the upgrade price: ₦50,000 less the unused credit", /Upgrade for ₦45,000/.test(body) && /less ₦5,000 for the days left/.test(body), (body.match(/Upgrade for [^\n]*/) ?? [""])[0]);
ok("cancel section: 1 day used ₦166.67, fee ₦500, refunded ₦4,333.33", /Days used \(1\)/.test(body) && /₦166\.67/.test(body) && /₦500/.test(body) && /₦4,333\.33/.test(body));
ok("the 3-day cut-off time is shown", /You can cancel until/.test(body));
await page.screenshot({ path: SHOTS + "/sub-monthly-desktop.png", fullPage: true });
const acct = await page.goto(WEB + "/account", { waitUntil: "networkidle" });
ok("My account now shows 'Paid plan'", /Paid plan/.test(await text(page)));
await page.goto(WEB + "/dashboard/subscription", { waitUntil: "networkidle" });
await page.getByRole("heading", { name: "Cancel your plan" }).waitFor();

section("4. Cancelling: a confirmation that names the consequence");
await page.getByRole("button", { name: "Cancel my subscription" }).click();
const dlg = page.getByRole("alertdialog");
await dlg.waitFor();
const dtxt = await dlg.innerText();
ok("dialog says the refund and that access ends now", /refunded ₦4,333\.33/.test(dtxt) && /access ends now/i.test(dtxt));
await dlg.getByRole("button", { name: "Keep my plan" }).click();
await dlg.waitFor({ state: "hidden" });
ok("'Keep my plan' changes nothing", (await subOf(x.id)).status === "active");
await page.getByRole("button", { name: "Cancel my subscription" }).click();
await page.getByRole("alertdialog").getByRole("button", { name: "Yes, cancel" }).click();
await page.getByText(/Your subscription is cancelled/).waitFor({ timeout: 15000 });
await page.getByRole("heading", { name: "Your refunds" }).waitFor({ timeout: 15000 });
body = await text(page);
ok("cancelled: no plan again, the refund is listed with an honest status", /No plan yet/.test(body) && !/Free plan/.test(body) && /Your refunds/i.test(body) && /₦4,333\.33/.test(body) && /Problem|On its way/.test(body));
ok("server agrees (cancelled, refund row)", (await subOf(x.id)).status === "cancelled" && (await prisma.refund.count({ where: { userId: x.id } })) === 1);
await page.screenshot({ path: SHOTS + "/sub-cancelled-desktop.png", fullPage: true });
await page.context().close();

section("5. Annual plan: no cancel or downgrade offered anywhere");
const y = await newLandlord("ui2");
await pay(y, "annual");
page = await open(y);
await page.goto(WEB + "/dashboard/subscription", { waitUntil: "networkidle" });
await page.getByText("Annual plan").first().waitFor();
body = await text(page);
ok("explains annual can't be cancelled or downgraded, no refund", /Annual plans can’t be cancelled or downgraded, and there’s no refund/.test(body));
ok("no Cancel button and no Downgrade button", (await page.getByRole("button", { name: /Cancel my subscription/ }).count()) === 0 && (await page.getByRole("button", { name: /Downgrade/ }).count()) === 0);
ok("other plans can't be bought: monthly shows why instead of a button", !/Subscribe for ₦5,000/.test(body) && /can’t be changed or cancelled|can't be changed or cancelled/.test(body));
await page.screenshot({ path: SHOTS + "/sub-annual-desktop.png", fullPage: true });
await page.context().close();

section("6. Monthly plan: no 'Downgrade to Free' (there is no free tier)");
const z = await newLandlord("ui3");
await pay(z, "monthly");
page = await open(z);
await page.goto(WEB + "/dashboard/subscription", { waitUntil: "networkidle" });
await page.getByRole("heading", { name: "Cancel your plan" }).waitFor({ timeout: 15000 });
body = await text(page);
ok("no Downgrade button and no Free plan card", (await page.getByRole("button", { name: /Downgrade/ }).count()) === 0 && !/Free plan|₦0\b/.test(body));
ok("says what happens at the end: no new listings until you pay again, existing ones stay", /can’t post new listings until you pay again/.test(body) && /Listings you’ve posted stay/.test(body));
await page.context().close();

section("7. Posting a listing: the wizard follows the allowance");
const wizard = async (acct) => {
  const p = await open(acct);
  await p.goto(WEB + "/dashboard/listings/new", { waitUntil: "networkidle" });
  await p.waitForSelector("#ptype");
  await p.selectOption("#ptype", { index: 1 });
  await p.selectOption("#state", "Lagos");
  await p.locator("select").nth(2).selectOption({ index: 1 });
  await p.getByRole("button", { name: "Continue" }).click();
  await p.fill("#price", "1500000");
  await p.selectOption("#bedrooms", { index: 2 });
  await p.selectOption("#bathrooms", { index: 2 });
  await p.getByRole("button", { name: "Continue" }).click();
  await p.locator("textarea").first().fill("A bright two bedroom flat close to the main road with steady power and water supply.");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await p.setInputFiles("#photos", { name: "front.png", mimeType: "image/png", buffer: png });
  await p.getByRole("button", { name: "Continue" }).click();
  await p.getByRole("button", { name: "Submit for review" }).waitFor();
  return p;
};
const w = await newLandlord("ui4");
let wp = await wizard(w);
ok("a landlord with no plan is told up front, on the wizard, that posting needs a plan", /You need a plan to post a listing/.test(await text(wp)));
await wp.getByRole("button", { name: "Submit for review" }).click();
await wp.getByRole("heading", { name: "Choose a plan to post your listing" }).waitFor({ timeout: 20000 });
body = await text(wp);
ok("submitting with no plan is declined with a clear reason; draft kept; NOTHING created", /You need an active plan \(Monthly or Annual\)/.test(body) && /kept as a draft/.test(body) && (await prisma.listing.count({ where: { landlordId: w.id } })) === 0);
await wp.getByRole("button", { name: "Choose a plan" }).click();
await wp.waitForURL(/\/dashboard\/subscription/);
ok("…and 'Choose a plan' goes to the plans page", true);
await wp.context().close();
const v = await compLandlord(await newLandlord("ui5")); // plan access: 5 slots
for (let n = 1; n <= 5; n++) await addListing(v, n);
wp = await wizard(v);
ok("a landlord WITH a plan sees no 'needs a plan' banner", !/You need a plan to post a listing/.test(await text(wp)));
await wp.getByRole("button", { name: "Submit for review" }).click();
await wp.getByRole("heading", { name: "You’ve used your listing slots" }).waitFor({ timeout: 20000 });
body = await text(wp);
ok("a sixth listing on a 5-slot plan is declined with a clear reason; draft kept; nothing created", /all 5 of your listing slots/.test(body) && (await prisma.listing.count({ where: { landlordId: v.id } })) === 5);
await wp.getByRole("button", { name: "See plans and upgrade" }).click();
await wp.waitForURL(/\/dashboard\/subscription/);
ok("…and 'See plans and upgrade' goes to the plans page", true);
await wp.context().close();

section("8. Responsive: tablet and phone have no sideways scroll");
for (const [name, vp] of [["tablet", { width: 768, height: 1024 }], ["mobile", { width: 390, height: 844 }]]) {
  const p = await open(z, vp);
  await p.goto(WEB + "/dashboard/subscription", { waitUntil: "networkidle" });
  await p.getByRole("heading", { name: "Upgrade your plan" }).waitFor();
  const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  ok(`${name}: no horizontal overflow`, over <= 1, `overflow ${over}px`);
  await p.screenshot({ path: `${SHOTS}/sub-${name}.png`, fullPage: true });
  await p.context().close();
}

section("9. Console");
ok("no page errors or console errors during any of it", problems.length === 0, problems.slice(0, 3).join(" | "));
await browser.close();
await done();
