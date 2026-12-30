// Browser check: an admin action that fails (verify, reject, approve, resolve, activate) keeps its confirmation dialog
// open and says why, instead of closing over the failure (web :3000, API :4000, LOCAL db + fake S3).
//
// Every failure is made by intercepting the BROWSER's own PATCH request, so it never reaches the API and the database stays
// unchanged; the successful retries at the end go through to the real (throwaway) API on purpose.
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const WEB = "http://localhost:3000";
const SHOTS = (process.env.SHOTS_DIR ?? import.meta.dirname + "/.shots");
fs.mkdirSync(SHOTS, { recursive: true });
const API_DIR = (import.meta.dirname + "/../nexthome-api");
const DB_URL = "postgresql://postgres:postgres@localhost:5432/nexthome_deltest";
const { PrismaClient } = createRequire(API_DIR + "/package.json")("@prisma/client");
const prisma = new PrismaClient({ datasourceUrl: DB_URL });
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
const section = (t) => console.log(`\n=== ${t} ===`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = String(Date.now()).slice(-6);

// ---- test data (local throwaway database only) -----------------------------------------------------------------------
const seedS3 = (key) => fetch(`http://127.0.0.1:4010/__seed?key=${encodeURIComponent(key)}`, { method: "POST" });
const pendingUser = async (name) => {
  const email = `${name.toLowerCase().replace(/\s+/g, "-")}-${stamp}@t.test`;
  const user = await prisma.user.create({ data: { name, email, passwordHash: "x", roles: { create: [{ role: "landlord", state: "pending_admin_document_review", documentSubmittedAt: new Date() }] } } });
  const key = `documents/${user.id}/id.pdf`; // a pdf, which the admin viewer always shows, so Verify is enabled
  await seedS3(key);
  await prisma.userRole.update({ where: { userId_role: { userId: user.id, role: "landlord" } }, data: { documentUrl: key } });
  return user;
};
const roleState = async (userId) => (await prisma.userRole.findUnique({ where: { userId_role: { userId, role: "landlord" } } })).state;
const plainLandlord = (name) => prisma.user.create({ data: { name, email: `${name.toLowerCase().replace(/\s+/g, "-")}-${stamp}@t.test`, passwordHash: "x", roles: { create: [{ role: "landlord", state: "role_verified" }] } } });

const alpha = await pendingUser("ActErr Alpha");   // reject: failures, cancel, retry
const beta = await pendingUser("ActErr Beta");     // reject succeeds but the list re-read fails
const gamma = await pendingUser("ActErr Gamma");   // verify
const delta = await plainLandlord("ActErr Delta"); // activate subscription
const owner = await prisma.user.findUnique({ where: { email: "landlord@demo.test" } });
const listing = await prisma.listing.create({ data: { landlordId: owner.id, type: "rent", title: `ActErr Listing ${stamp}`, description: "A flat used by the action-error test.", price: 1000000, state: "Lagos", bedrooms: 2, photoUrl: "http://localhost:4010/nexthome-test/photo.jpg", galleryUrls: [] } });
const complaint = await prisma.complaintTicket.create({ data: { subject: `ActErr complaint ${stamp}`, body: "Used by the action-error test." } });

// ---- the browser, with its admin PATCH requests under our control --------------------------------------------------------
const CORS = { "access-control-allow-origin": WEB, "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "GET,POST,PATCH,OPTIONS" };
const patch = { mode: "ok", count: 0 };      // ok | 500 | 409 | abort | slow500
const refresh = { failUsers: false };         // makes the list re-read (GET /admin/users) fail
const json = (status, message) => ({ status, headers: CORS, contentType: "application/json", body: JSON.stringify({ message }) });

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.route(/^http:\/\/localhost:4000\/admin\/.*/, async (route) => {
  const req = route.request();
  if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
  if (req.method() === "GET" && refresh.failUsers && /\/admin\/users(\?.*)?$/.test(req.url())) return route.fulfill(json(500, "boom"));
  if (req.method() !== "PATCH") return route.continue();
  patch.count++;
  if (patch.mode === "500") return route.fulfill(json(500, "Couldn't update that role."));
  if (patch.mode === "409") return route.fulfill(json(409, "This role is already verified."));
  if (patch.mode === "abort") return route.abort("failed");
  if (patch.mode === "slow500") { await sleep(1500); return route.fulfill(json(500, "Slow failure.")); }
  return route.continue();
});

await page.goto(WEB + "/login", { waitUntil: "networkidle" });
await page.fill("#email", "admin@demo.test"); await page.fill("#password", "password123"); await page.click('button[type="submit"]');
await page.waitForTimeout(2500);

const confirm = () => page.getByRole("alertdialog");
const confirmBtn = (label) => confirm().getByRole("button", { name: label, exact: true });
const userCard = (name) => page.locator("li", { has: page.getByText(name, { exact: true }) }).first();
const openReject = async (name) => {
  await userCard(name).getByRole("button", { name: "Review document" }).click();
  const dlg = page.getByRole("dialog");
  await dlg.waitFor();
  await page.waitForTimeout(500);
  await dlg.getByRole("button", { name: "Reject", exact: true }).click();
  await confirm().waitFor();
};
const alertText = async () => (await confirm().getByRole("alert").allInnerTexts()).join(" ");

// ---- Users: reject a role --------------------------------------------------------------------------------------------
section("1. Users: a failed Reject keeps the dialog open and says why");
await page.goto(WEB + "/admin/users", { waitUntil: "networkidle" });
await openReject("ActErr Alpha");
patch.mode = "500"; patch.count = 0;
await confirmBtn("Reject").click();
await page.waitForTimeout(800);
ok("the dialog is still open", await confirm().isVisible());
ok("it shows the server's message", (await alertText()).includes("Couldn't update that role."), await alertText());
ok("the button can be pressed again", await confirmBtn("Reject").isEnabled());
ok("exactly one request was sent", patch.count === 1, String(patch.count));
ok("nothing changed in the database", (await roleState(alpha.id)) === "pending_admin_document_review");
await page.screenshot({ path: `${SHOTS}/actionerror-reject.png` });

patch.mode = "abort";
await confirmBtn("Reject").click();
await page.waitForTimeout(800);
ok("a lost connection says the server can't be reached", (await alertText()).includes("Couldn't reach the server"), await alertText());

patch.mode = "409";
await confirmBtn("Reject").click();
await page.waitForTimeout(800);
ok("a 409 shows the server's own sentence", (await alertText()).includes("This role is already verified."), await alertText());

await confirm().getByRole("button", { name: "Cancel" }).click();
await confirm().waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
ok("Cancel closes the dialog", (await confirm().count()) === 0);
await openReject("ActErr Alpha");
ok("reopening it shows no leftover error", (await confirm().getByRole("alert").count()) === 0);

section("2. While the request runs the dialog is locked");
patch.mode = "slow500"; patch.count = 0;
await confirmBtn("Reject").click();
await page.waitForTimeout(300);
ok("the confirm button is disabled", await confirmBtn("Reject").isDisabled());
ok("Cancel is disabled", await confirm().getByRole("button", { name: "Cancel" }).isDisabled());
await page.keyboard.press("Escape");
ok("Escape does not close it", await confirm().isVisible());
await confirmBtn("Reject").click({ force: true, timeout: 500 }).catch(() => {});
await page.waitForTimeout(1800);
ok("only one request was ever sent", patch.count === 1, String(patch.count));
ok("afterwards the failure is shown", (await alertText()).includes("Slow failure."));

section("3. Retrying after the problem is gone works");
patch.mode = "ok";
await confirmBtn("Reject").click();
await page.waitForTimeout(1500);
await confirm().waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
ok("the dialog closes on success", (await confirm().count()) === 0);
ok("the role went back to Role Added", (await roleState(alpha.id)) === "role_added");

// ---- the action worked but the list could not be re-read ------------------------------------------------------------------
section("4. The change saved but the list refresh failed: not reported as a failed action");
await page.goto(WEB + "/admin/users", { waitUntil: "networkidle" });
await openReject("ActErr Beta");
refresh.failUsers = true; patch.mode = "ok";
await confirmBtn("Reject").click();
await page.waitForTimeout(1500);
{
  await confirm().waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  const body = await page.locator("body").innerText();
  ok("the dialog closed", (await confirm().count()) === 0);
  ok("no action error is shown", !body.includes("Couldn't update") && !body.includes("Something went wrong"));
  ok("the list says it couldn't refresh", body.includes("Couldn't refresh users"));
  ok("the change was saved", (await roleState(beta.id)) === "role_added");
}
refresh.failUsers = false;

// ---- verify ------------------------------------------------------------------------------------------------------------
section("5. Users: a failed Verify");
await page.goto(WEB + "/admin/users", { waitUntil: "networkidle" });
await userCard("ActErr Gamma").getByRole("button", { name: "Review document" }).click();
{
  const dlg = page.getByRole("dialog");
  await dlg.waitFor();
  await page.waitForTimeout(800);
  await dlg.getByRole("button", { name: "Verify", exact: true }).click();
  await confirm().waitFor();
  patch.mode = "500";
  await confirmBtn("Verify").click();
  await page.waitForTimeout(800);
  ok("the dialog stays open with the message", (await confirm().isVisible()) && (await alertText()).includes("Couldn't update that role."));
  ok("the role is unchanged", (await roleState(gamma.id)) === "pending_admin_document_review");
  patch.mode = "ok";
  await confirmBtn("Verify").click();
  await page.waitForTimeout(1500);
  await confirm().waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  ok("retry verifies it", (await confirm().count()) === 0 && (await roleState(gamma.id)) === "role_verified");
}

// ---- subscription ------------------------------------------------------------------------------------------------------
section("6. Users: a failed Activate Subscription");
await page.goto(WEB + "/admin/users", { waitUntil: "networkidle" });
await userCard("ActErr Delta").getByRole("button", { name: "Activate Subscription" }).click();
patch.mode = "500";
await confirmBtn("Activate").click();
await page.waitForTimeout(800);
{
  ok("the dialog stays open with the message", (await confirm().isVisible()) && (await alertText()).length > 0, await alertText());
  const role = await prisma.userRole.findUnique({ where: { userId_role: { userId: delta.id, role: "landlord" } } });
  ok("the subscription was not changed", role.subscriptionState !== "active");
  await confirm().getByRole("button", { name: "Cancel" }).click();
}

// ---- listings ----------------------------------------------------------------------------------------------------------
section("7. Listings: a failed Approve");
await page.goto(WEB + "/admin/listings", { waitUntil: "networkidle" });
await page.getByPlaceholder("Search listings by title").fill(`ActErr Listing ${stamp}`);
await page.getByRole("button", { name: "Review", exact: true }).first().click();
{
  const dlg = page.getByRole("dialog");
  await dlg.waitFor();
  await page.waitForTimeout(500);
  await dlg.getByRole("button", { name: "Approve", exact: true }).click();
  await confirm().waitFor();
  patch.mode = "500";
  await confirmBtn("Approve").click();
  await page.waitForTimeout(800);
  ok("the dialog stays open with the message", (await confirm().isVisible()) && (await alertText()).length > 0, await alertText());
  const row = await prisma.listing.findUnique({ where: { id: listing.id } });
  ok("the listing is still pending", row.status === "pending_review");
  patch.mode = "ok";
  await confirmBtn("Approve").click();
  await page.waitForTimeout(1500);
  await confirm().waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  ok("retry approves it", (await confirm().count()) === 0 && (await prisma.listing.findUnique({ where: { id: listing.id } })).status === "live");
}

// ---- complaints --------------------------------------------------------------------------------------------------------
section("8. Complaints: a failed Resolve");
await page.goto(WEB + "/admin/complaints", { waitUntil: "networkidle" });
{
  const card = page.locator("li", { has: page.getByText(complaint.subject, { exact: true }) }).first();
  await card.getByRole("button", { name: "Resolve" }).click();
  patch.mode = "500";
  await confirmBtn("Resolve").click();
  await page.waitForTimeout(800);
  ok("the dialog stays open with the message", (await confirm().isVisible()) && (await alertText()).length > 0, await alertText());
  ok("the complaint is still open", (await prisma.complaintTicket.findUnique({ where: { id: complaint.id } })).status === "open");
  patch.mode = "ok";
  await confirmBtn("Resolve").click();
  await page.waitForTimeout(1500);
  await confirm().waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  ok("retry resolves it", (await confirm().count()) === 0 && (await prisma.complaintTicket.findUnique({ where: { id: complaint.id } })).status === "resolved");
}

// ---- overview ----------------------------------------------------------------------------------------------------------
section("9. Overview: a failed Reject from 'Needs your attention'");
// The attention list shows the first three pending items; clear any others so this account is among them. (Throwaway test database.)
await prisma.userRole.updateMany({ where: { state: "pending_admin_document_review" }, data: { state: "role_added" } });
const eta = await pendingUser("ActErr Eta");
await page.goto(WEB + "/admin", { waitUntil: "networkidle" });
{
  const item = page.locator("li", { has: page.getByText("ActErr Eta", { exact: false }) }).first();
  await item.getByRole("button", { name: "Review" }).click();
  const dlg = page.getByRole("dialog");
  await dlg.waitFor();
  await page.waitForTimeout(500);
  await dlg.getByRole("button", { name: "Reject", exact: true }).click();
  await confirm().waitFor();
  patch.mode = "500";
  await confirmBtn("Reject").click();
  await page.waitForTimeout(800);
  ok("the dialog stays open with the message", (await confirm().isVisible()) && (await alertText()).includes("Couldn't update that role."));
  ok("the role is unchanged", (await roleState(eta.id)) === "pending_admin_document_review");
  await confirm().getByRole("button", { name: "Cancel" }).click();
}

ok("no uncaught page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
await browser.close();
await prisma.$disconnect();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
