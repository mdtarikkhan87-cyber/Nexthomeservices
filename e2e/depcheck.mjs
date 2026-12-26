// Real-browser smoke check of the production build (next start :3000) against the local API (:4000).
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
import fs from "node:fs";

const SHOTS = (process.env.SHOTS_DIR ?? import.meta.dirname + "/.shots");
fs.mkdirSync(SHOTS, { recursive: true });
const WEB = "http://localhost:3000";

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const results = [];
const ok = (name, pass, extra = "") => { results.push({ name, pass }); console.log(`${pass ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`); };

async function newPage(viewport) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const problems = { console: [], failed: [], imgs: [] };
  page.on("console", (m) => { if (m.type() === "error") problems.console.push(m.text()); });
  page.on("pageerror", (e) => problems.console.push("pageerror: " + e.message));
  page.on("response", (r) => {
    const u = r.url();
    if (u.includes("/_next/image")) problems.imgs.push({ url: u.slice(0, 120), status: r.status(), type: r.headers()["content-type"] });
    if (r.status() >= 400 && !u.includes("/_next/image")) problems.failed.push(`${r.status()} ${u.slice(0, 120)}`);
  });
  return { ctx, page, problems };
}

for (const [label, viewport] of [["desktop", { width: 1366, height: 900 }], ["mobile", { width: 390, height: 844 }]]) {
  const { ctx, page, problems } = await newPage(viewport);

  // Homepage
  await page.goto(WEB + "/", { waitUntil: "networkidle" });
  const title = await page.title();
  const h1 = await page.locator("h1").first().innerText().catch(() => "");
  await page.screenshot({ path: `${SHOTS}/dep-home-${label}.png` });
  ok(`[${label}] homepage renders`, !!h1, `h1="${h1.slice(0, 60)}" title="${title}"`);
  const cards = await page.locator('a[href^="/listing/"]').count();
  ok(`[${label}] homepage shows listing cards`, cards > 0, `${cards} links`);

  // Listing detail
  await page.goto(WEB + "/listing/seed-listing-1", { waitUntil: "networkidle" });
  const lh = await page.locator("h1").first().innerText().catch(() => "");
  await page.screenshot({ path: `${SHOTS}/dep-listing-${label}.png`, fullPage: true });
  ok(`[${label}] listing detail renders`, /studio/i.test(lh), `h1="${lh}"`);

  // images: every <img> loaded?
  const imgInfo = await page.$$eval("img", (els) => els.map((e) => ({ src: e.currentSrc || e.src, ok: e.complete && e.naturalWidth > 0 })));
  const bad = imgInfo.filter((i) => !i.ok);
  ok(`[${label}] listing page images all loaded`, imgInfo.length > 0 && bad.length === 0, `${imgInfo.length} imgs, ${bad.length} broken ${bad.map((b) => b.src.slice(0, 80)).join(" | ")}`);
  const optimised = problems.imgs.filter((i) => i.status === 200);
  ok(`[${label}] next/image optimiser served images`, optimised.length > 0, `${optimised.length} ok of ${problems.imgs.length} (${[...new Set(optimised.map((i) => i.type))].join(",")})`);

  // Search + services pages
  await page.goto(WEB + "/rent", { waitUntil: "networkidle" });
  ok(`[${label}] /rent renders`, (await page.locator('a[href^="/listing/"]').count()) > 0);
  await page.goto(WEB + "/services", { waitUntil: "networkidle" });
  await page.screenshot({ path: `${SHOTS}/dep-services-${label}.png` });
  ok(`[${label}] /services renders`, (await page.locator("h1").count()) > 0);

  const realFailed = problems.failed.filter((f) => !/favicon/.test(f));
  ok(`[${label}] no console/page errors`, problems.console.length === 0, problems.console.slice(0, 3).join(" | "));
  ok(`[${label}] no failed (4xx/5xx) requests`, realFailed.length === 0, realFailed.slice(0, 3).join(" | "));
  await ctx.close();
}

// Login + dashboard + realtime socket (touches the socket.io-client / ws bump)
{
  const { ctx, page, problems } = await newPage({ width: 1366, height: 900 });
  const sockets = [];
  page.on("websocket", (ws) => sockets.push(ws.url()));
  await page.goto(WEB + "/login", { waitUntil: "networkidle" });
  await page.fill('input[type="email"]', "tenant@demo.test");
  await page.fill('input[type="password"]', "password123");
  await Promise.all([page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15000 }).catch(() => {}), page.click('button[type="submit"]')]);
  await page.waitForLoadState("networkidle");
  ok("login as tenant succeeds", !page.url().includes("/login"), page.url());
  await page.goto(WEB + "/dashboard/saved", { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${SHOTS}/dep-saved.png` });
  ok("dashboard page loads when signed in", !/\/login/.test(page.url()), page.url());
  ok("realtime websocket connected (socket.io-client + ws)", sockets.length > 0, sockets.join(","));
  ok("no console errors while signed in", problems.console.length === 0, problems.console.slice(0, 3).join(" | "));
  await ctx.close();
}

await browser.close();
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
