// Browser check: a failed admin data load shows an error with a Retry button, never an empty list
// (web :3000, API :4000, LOCAL db). The API is made to fail by intercepting the browser's own requests;
// the real API is never changed.
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const WEB = "http://localhost:3000";
const API = "localhost:4000";
const SHOTS = (process.env.SHOTS_DIR ?? import.meta.dirname + "/.shots");
fs.mkdirSync(SHOTS, { recursive: true });
const API_DIR = (import.meta.dirname + "/../nexthome-api");
const DB_URL = "postgresql://postgres:postgres@localhost:5432/nexthome_deltest";
const { PrismaClient } = createRequire(API_DIR + "/package.json")("@prisma/client");
const prisma = new PrismaClient({ datasourceUrl: DB_URL });
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };

const tenant = await prisma.user.findUnique({ where: { email: "tenant@demo.test" } });

// Each admin list can be told to behave: "ok" (pass through to the real API), "fail" (HTTP 500) or "empty" (a real,
// successful, empty answer). The browser asks the API from another origin, so the answers carry CORS headers.
const mode = { users: "ok", listings: "ok", complaints: "ok", activity: "ok" };
const CORS = { "access-control-allow-origin": WEB, "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "GET,POST,PATCH,OPTIONS" };
const intercept = async (page) => {
  for (const key of Object.keys(mode)) {
    await page.route(new RegExp(`^https?://${API.replace(".", "\\.")}/admin/${key}(\\?.*)?$`), (route) => {
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
      if (mode[key] === "fail") return route.fulfill({ status: 500, headers: CORS, contentType: "application/json", body: JSON.stringify({ message: "boom" }) });
      if (mode[key] === "empty") return route.fulfill({ status: 200, headers: CORS, contentType: "application/json", body: "[]" });
      return route.continue();
    });
  }
};

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(WEB + "/login", { waitUntil: "networkidle" });
await page.fill("#email", "admin@demo.test"); await page.fill("#password", "password123"); await page.click('button[type="submit"]');
await page.waitForTimeout(2500);
await intercept(page);

const text = () => page.locator("body").innerText();
const retry = () => page.getByRole("button", { name: "Retry" });
// Next.js always renders its own hidden role="alert" (#__next-route-announcer__); count only the app's alerts.
const appAlerts = () => page.locator('[role="alert"]:not(#__next-route-announcer__)');

// ---- a section whose first load fails, then recovers ----------------------------------------------------------------
const sections = [
  { key: "users", path: "/admin/users", what: "users", empty: "No users yet", data: () => tenant.name },
  { key: "listings", path: "/admin/listings", what: "listings", empty: "No property listings", data: () => null },
  { key: "complaints", path: "/admin/complaints", what: "complaints", empty: "No complaints", data: () => null },
  { key: "activity", path: "/admin/activity", what: "activity", empty: "No activity yet", data: () => null },
];
for (const s of sections) {
  mode[s.key] = "fail";
  await page.goto(WEB + s.path, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  let body = await text();
  ok(`${s.key}: a failed load says so`, body.includes(`Couldn't load ${s.what}`));
  ok(`${s.key}: a failed load is NOT shown as empty`, !body.includes(s.empty));
  ok(`${s.key}: the error is announced as an alert`, (await appAlerts().count()) > 0);
  ok(`${s.key}: there is a Retry button`, (await retry().count()) === 1);
  await page.screenshot({ path: `${SHOTS}/adminerror-${s.key}.png` });

  mode[s.key] = "ok";
  await retry().click();
  await page.waitForTimeout(1200);
  body = await text();
  ok(`${s.key}: Retry recovers (error gone)`, !body.includes("Couldn't load") && (await appAlerts().count()) === 0);
  const expected = s.data();
  if (expected) ok(`${s.key}: Retry shows the real data`, body.includes(expected));
}

// ---- a real, successful, EMPTY answer still shows the normal empty state, with no error -----------------------------
mode.users = "empty";
await page.goto(WEB + "/admin/users", { waitUntil: "networkidle" });
await page.waitForTimeout(800);
{
  const body = await text();
  ok("users: a genuinely empty list still says 'No users yet'", body.includes("No users yet"));
  ok("users: ...and shows no error", !body.includes("Couldn't") && (await retry().count()) === 0);
}
mode.users = "ok";

// ---- Overview: one failed list must not read as zeros ----------------------------------------------------------------
mode.complaints = "fail";
await page.goto(WEB + "/admin", { waitUntil: "networkidle" });
await page.waitForTimeout(800);
{
  const body = await text();
  ok("overview: a failed list shows the error", body.includes("Couldn't load the overview"));
  ok("overview: no counts are shown while a list failed", !body.includes("Pending users") && !body.includes("Open complaints"));
  mode.complaints = "ok";
  await retry().click();
  await page.waitForTimeout(1200);
  const after = await text();
  ok("overview: Retry brings the counts back", after.includes("Pending users") && after.includes("Open complaints") && !after.includes("Couldn't load"));
}

// ---- Messages uses the same user list for its search -----------------------------------------------------------------
mode.users = "fail";
await page.goto(WEB + "/admin/messages", { waitUntil: "networkidle" });
await page.waitForTimeout(800);
{
  const body = await text();
  ok("messages: a failed user list shows the error, not a search box", body.includes("Couldn't load accounts") && (await page.locator("#message-user-search").count()) === 0);
  mode.users = "ok";
  await retry().click();
  await page.waitForTimeout(1200);
  ok("messages: Retry brings the search back", (await page.locator("#message-user-search").count()) === 1);
}

ok("no uncaught page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
await browser.close();
await prisma.$disconnect();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
