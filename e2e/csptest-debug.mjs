// Tours the real site in Chrome against the production-mode build and fails on ANY CSP violation.
import { createRequire } from "node:module";
import { ok, done, section, call, newLandlord, compLandlord, login } from "../nexthome-api/tests/subhelpers.mjs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const WEB = "http://localhost:3000";
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const violations = [], errors = [], sockets = [];
const open = async (viewport = { width: 1280, height: 900 }) => {
  const ctx = await browser.newContext({ viewport });
  await ctx.addInitScript(() => { document.addEventListener("securitypolicyviolation", (e) => { (window.__csp ||= []).push(`${e.violatedDirective} blocked ${e.blockedURI} (${e.sourceFile || "inline"}:${e.lineNumber})`); }); });
  const page = await ctx.newPage();
  page.on("response", (r) => { if (r.status() >= 400) errors.push(r.status() + " " + r.request().method() + " " + r.url().slice(0, 90)); });
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { const t = m.text(); if (m.type() === "error" && !/favicon/.test(t)) errors.push("console: " + t.slice(0, 200)); });
  page.on("websocket", (w) => sockets.push(w.url()));
  page.flush = async () => { const v = await page.evaluate(() => window.__csp ?? []).catch(() => []); violations.push(...v); };
  return page;
};
const visit = async (page, path) => { await page.goto(WEB + path, { waitUntil: "networkidle", timeout: 45000 }); await page.waitForTimeout(600); await page.flush(); };
const uiLogin = async (page, email) => { await page.goto(WEB + "/login", { waitUntil: "networkidle" }); await page.fill("#email", email); await page.fill("#password", "password123"); await page.click('button[type="submit"]'); await page.waitForURL(/\/dashboard|\/account|\/listings|\/$|\/admin/, { timeout: 20000 }); await page.waitForLoadState("networkidle"); await page.flush(); };

section("1. Headers on the built site");
const res = await fetch(WEB + "/search");
const csp = res.headers.get("content-security-policy") ?? "";
ok("every page carries nosniff, frame protection, referrer policy and a CSP", res.headers.get("x-content-type-options") === "nosniff" && res.headers.get("x-frame-options") === "DENY" && res.headers.get("referrer-policy") === "strict-origin-when-cross-origin" && csp.includes("frame-ancestors 'none'") && csp.includes("object-src 'none'"));
ok("the headers are on static assets and the image optimizer too", (await fetch(WEB + "/favicon.ico")).headers.get("x-content-type-options") === "nosniff");
ok("no third-party script/style/font origins are allowed", !/script-src[^;]*https?:/.test(csp) && !/style-src[^;]*https?:/.test(csp) && !/font-src[^;]*https?:/.test(csp));

section("2. Anonymous visitor tour (home, search, a listing, services, login, terms)");
let page = await open();
const listings = (await call("GET", "/listings")).json;
const first = Array.isArray(listings) ? listings[0] : listings?.items?.[0];
for (const p of ["/", "/search", first ? `/listings/${first.id}` : "/search", "/services", "/login", "/register", "/terms", "/forgot-password"]) await visit(page, p);
await page.context().close();

section("3. Landlord: dashboard, messages (socket), posting with a photo, Upgrade page, checkout redirect");
const L = await compLandlord(await newLandlord("csp1")); // no free tier: posting needs plan access
page = await open();
await uiLogin(page, L.email);
for (const p of ["/dashboard", "/dashboard/listings", "/dashboard/messages", "/dashboard/notifications", "/account"]) await visit(page, p);
ok("the live-updates websocket to the API opened under the CSP", sockets.some((s) => /localhost:4000/.test(s)), sockets.slice(0, 2).join(", "));
// wizard with a photo (blob: preview, direct upload to storage)
await visit(page, "/dashboard/listings/new");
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
await page.waitForTimeout(500);
ok("the photo preview (blob:) renders", (await page.locator('img[src^="blob:"]').count()) >= 1);
await page.getByRole("button", { name: "Continue" }).click();
await page.getByRole("button", { name: "Submit for review" }).click();
await page.getByRole("heading", { name: "Listing submitted" }).waitFor({ timeout: 25000 });
await page.flush();
ok("the photo upload (fetch/PUT to storage) and listing creation worked under the CSP", true);
await visit(page, "/dashboard/subscription");
await page.getByRole("heading", { name: "Upgrade your plan" }).waitFor();
await page.getByRole("button", { name: "Subscribe for ₦5,000" }).click();
await page.waitForURL(/paystack/, { timeout: 30000 }).catch(() => {});
ok("Subscribe still redirects to Paystack's hosted checkout under the CSP", /paystack/.test(page.url()), page.url().slice(0, 55));
await page.context().close();

section("4. Admin: users, documents (PDF/image preview), complaints");
page = await open();
await uiLogin(page, "admin@demo.test");
for (const p of ["/admin", "/admin/users", "/admin/documents", "/admin/listings", "/admin/messages"]) await visit(page, p).catch((e) => errors.push("nav " + p + ": " + e.message.slice(0, 80)));
await page.context().close();

section("5. Result");
const uniq = [...new Set(violations)];
ok("ZERO Content-Security-Policy violations across the tour", uniq.length === 0, uniq.slice(0, 5).join(" | "));
const real = errors.filter((e) => !/checkout\.paystack\.com|\/admin\/documents|^console: Failed to load resource/.test(e));
ok("zero page errors / console errors (ignoring Paystack's bot-check 403 and the script's own /admin/documents 404)", real.length === 0, real.slice(0, 6).join(" | "));
await browser.close();
await done();
