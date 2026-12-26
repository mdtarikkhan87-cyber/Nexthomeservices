// Real-browser test of the Verification Check UI (web build on :3000, API on :4000 -> LOCAL db + fake S3).
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const WEB = "http://localhost:3000", API = "http://localhost:4000";
const SHOTS = (process.env.SHOTS_DIR ?? import.meta.dirname + "/.shots");
fs.mkdirSync(SHOTS, { recursive: true });
const API_DIR = (import.meta.dirname + "/../nexthome-api");
const { PrismaClient } = createRequire(API_DIR + "/package.json")("@prisma/client");
const prisma = new PrismaClient({ datasourceUrl: "postgresql://postgres:postgres@localhost:5432/nexthome_deltest" });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
const section = (t) => console.log(`\n=== ${t} ===`);
const pdf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");
const file = (name) => ({ name, mimeType: "application/pdf", buffer: pdf });

async function newPage(viewport = { width: 1280, height: 900 }) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const problems = { pageErrors: [], consoleErrors: [] };
  page.on("pageerror", (e) => problems.pageErrors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) problems.consoleErrors.push(m.text()); });
  return { ctx, page, problems };
}
const bodyText = (page) => page.locator("body").innerText();
async function startRegistration(page, roleName) {
  await page.goto(WEB + "/register", { waitUntil: "networkidle" });
  await page.getByRole("checkbox", { name: roleName }).click();
  await page.getByRole("button", { name: /^Continue/ }).click();
  await page.waitForSelector("#reg-name");
}
async function verifyPhoneInUi(page) {
  await page.getByRole("button", { name: "Send verification code" }).click();
  await page.getByPlaceholder("123456").fill("123456");
  await page.getByRole("button", { name: "Verify code" }).click();
  await page.getByText("Verified", { exact: true }).waitFor({ timeout: 10000 });
}
const fillCommon = async (page, { name, email, phone }) => {
  await page.fill("#reg-name", name);
  await page.fill("#phone", phone);
  await page.fill("#reg-email", email);
  await page.fill("#reg-password", "Password123!");
  await page.fill("#mmn", "Mother");
};

section("1. Details step: account type and date of birth");
{
  const { ctx, page, problems } = await newPage();
  await startRegistration(page, /Renter/);
  ok("an account-type choice is offered, individual selected by default", (await page.getByRole("radio", { name: /An individual/ }).getAttribute("aria-checked")) === "true" && (await page.getByRole("radio", { name: /A company or business/ }).count()) === 1);
  ok("individual: date of birth is asked, company name is not", (await page.locator("#reg-dob").count()) === 1 && (await page.locator("#reg-company").count()) === 0);
  await fillCommon(page, { name: "Ada Okafor", email: "ui-ada@t.test", phone: "+2347011100001" });
  await page.fill("#reg-dob", "2015-01-01");
  await page.getByRole("button", { name: /^Continue/ }).click();
  ok("under 18: blocked on the page with a clear message", /at least 18/i.test(await bodyText(page)) && (await page.locator("#reg-dob").count()) === 1);
  await page.fill("#reg-dob", "");
  await page.getByRole("button", { name: /^Continue/ }).click();
  ok("no date of birth: blocked", /Enter your date of birth/i.test(await bodyText(page)));
  await page.getByRole("radio", { name: /A company or business/ }).click();
  ok("company: company name asked, date of birth hidden, name label says representative", (await page.locator("#reg-company").count()) === 1 && (await page.locator("#reg-dob").count()) === 0 && /company representative/i.test(await bodyText(page)));
  await page.getByRole("button", { name: /^Continue/ }).click();
  ok("company without a name: blocked", /company name exactly/i.test(await bodyText(page)));
  await page.screenshot({ path: SHOTS + "/ident-details-company.png" });
  ok("no page errors on the details step", problems.pageErrors.length === 0 && problems.consoleErrors.length === 0, JSON.stringify(problems));
  await ctx.close();
}

section("2. Individual: full signup through the UI");
{
  const { ctx, page, problems } = await newPage();
  await startRegistration(page, /Landlord/);
  await fillCommon(page, { name: "Tolu Bello", email: "ui-tolu@t.test", phone: "+2347011100002" });
  await page.fill("#reg-dob", "1988-03-09");
  await page.getByRole("button", { name: /^Continue/ }).click();
  await page.waitForSelector("#doc-id");
  const text = await bodyText(page);
  ok("the upload step says documents must be in English or translated and attested into English", /Documents must be in English, or translated and attested into English\./.test(text));
  ok("one slot, asking for a government-issued photo ID, no longer 'ID or utility bill'", (await page.locator('input[type="file"]').count()) === 1 && /Government-issued photo ID/.test(text) && !/utility bill/i.test(text));
  ok("the file input is tied to the language note for screen readers", /doc-language-note/.test((await page.locator("#doc-id").getAttribute("aria-describedby")) ?? ""));
  await page.screenshot({ path: SHOTS + "/ident-upload-individual.png", fullPage: true });
  const submit = page.getByRole("button", { name: "Submit for review" });
  ok("submit is disabled until the phone is verified and a file chosen", await submit.isDisabled());
  await verifyPhoneInUi(page);
  await page.setInputFiles("#doc-id", file("licence.pdf"));
  await submit.click();
  await page.getByText("Almost there").waitFor({ timeout: 15000 });
  const u = await prisma.user.findUnique({ where: { email: "ui-tolu@t.test" }, include: { roles: true } });
  ok("account created with the date of birth, as an individual, role under review, phone verified", u?.dateOfBirth?.toISOString().slice(0, 10) === "1988-03-09" && u.accountType === "individual" && u.roles[0].state === "pending_admin_document_review" && Boolean(u.phoneVerifiedAt));
  ok("no page errors", problems.pageErrors.length === 0 && problems.consoleErrors.length === 0, JSON.stringify(problems));
  await ctx.close();
}

section("3. Company: three documents through the UI");
{
  const { ctx, page, problems } = await newPage();
  await startRegistration(page, /Landlord/);
  await fillCommon(page, { name: "Chinedu Eze", email: "ui-co@t.test", phone: "+2347011100003" });
  await page.getByRole("radio", { name: /A company or business/ }).click();
  await page.fill("#reg-company", "Eze Homes Ltd");
  await page.getByRole("button", { name: /^Continue/ }).click();
  await page.waitForSelector("#doc-cac");
  const text = await bodyText(page);
  ok("three upload slots: representative's ID, CAC certificate, proof of address", (await page.locator('input[type="file"]').count()) === 3 && /representing the company/.test(text) && /CAC registration certificate/.test(text) && /Proof of address/.test(text));
  ok("the English-language note is on this step too", /Documents must be in English, or translated and attested into English\./.test(text));
  await page.screenshot({ path: SHOTS + "/ident-upload-company.png", fullPage: true });
  await verifyPhoneInUi(page);
  const submit = page.getByRole("button", { name: "Submit for review" });
  await page.setInputFiles("#doc-id", file("rep-id.pdf"));
  await page.setInputFiles("#doc-cac", file("cac.pdf"));
  ok("two of three files: still disabled", await submit.isDisabled());
  await page.setInputFiles("#doc-address", file("address.pdf"));
  ok("all three: enabled", await submit.isEnabled());
  await submit.click();
  await page.getByText("Almost there").waitFor({ timeout: 15000 });
  const u = await prisma.user.findUnique({ where: { email: "ui-co@t.test" }, include: { roles: true, documents: true } });
  ok("saved as a company with its name and both papers; the ID is on the role", u?.accountType === "company" && u.companyName === "Eze Homes Ltd" && u.documents.length === 2 && Boolean(u.roles[0].documentUrl) && u.dateOfBirth === null);
  ok("no page errors", problems.pageErrors.length === 0 && problems.consoleErrors.length === 0, JSON.stringify(problems));
  await ctx.close();
}

section("4. Admin review shows the date of birth and the company papers");
{
  const { ctx, page, problems } = await newPage();
  await page.goto(WEB + "/login", { waitUntil: "networkidle" });
  await page.fill("#email", "admin@demo.test"); await page.fill("#password", "password123");
  await page.click('button[type="submit"]');
  await page.waitForURL(/admin/, { timeout: 15000 }).catch(() => {});
  await page.goto(WEB + "/admin/users", { waitUntil: "networkidle" });
  const card = (n) => page.locator("li", { has: page.getByText(n, { exact: true }) }).filter({ has: page.getByRole("button", { name: "Review document" }) }).first();
  await card("Tolu Bello").getByRole("button", { name: "Review document" }).click();
  const dlg = page.getByRole("dialog");
  await dlg.waitFor();
  await dlg.getByText("Entered by the applicant").waitFor();
  let t = await dlg.innerText();
  ok("individual: the date of birth sits with the document", /9 March 1988/.test(t) && /Date of birth/.test(t) && !/Company name/.test(t));
  ok("the reviewer is reminded of the English requirement", /in English, or translated and attested/.test(t));
  await page.waitForTimeout(500);
  const verifyBtn = dlg.getByRole("button", { name: "Verify", exact: true });
  ok("Verify is available once the document is visible", await verifyBtn.isEnabled());
  await page.screenshot({ path: SHOTS + "/ident-admin-individual.png" });
  await dlg.getByRole("button", { name: "Close" }).click();

  ok("the users list shows the company name on a company account", (await page.getByText("Eze Homes Ltd").count()) >= 1);
  await card("Chinedu Eze").getByRole("button", { name: "Review document" }).click();
  await dlg.getByText("Entered by the applicant").waitFor();
  await page.waitForTimeout(800);
  t = await dlg.innerText();
  ok("company: company name, representative, and no date of birth row", /Company name/.test(t) && /Eze Homes Ltd/.test(t) && /Representative/.test(t) && !/Date of birth/.test(t));
  ok("company: three document sections", /Government-issued photo ID of the representative/.test(t) && /CAC registration certificate/.test(t) && /Proof of address/.test(t));
  ok("company: Verify enabled with all three viewable", await dlg.getByRole("button", { name: "Verify", exact: true }).isEnabled());
  await page.screenshot({ path: SHOTS + "/ident-admin-company.png" });
  await dlg.getByRole("button", { name: "Verify", exact: true }).click();
  await page.getByRole("button", { name: "Verify", exact: true }).last().click();
  await page.waitForTimeout(1200);
  const role = await prisma.userRole.findFirst({ where: { user: { email: "ui-co@t.test" } } });
  ok("verifying the company in the UI works", role?.state === "role_verified", role?.state);
  ok("no page errors", problems.pageErrors.length === 0 && problems.consoleErrors.length === 0, JSON.stringify(problems));
  await ctx.close();
}

section("5. An account from before this check adds a role: asked for a date of birth");
{
  const { ctx, page, problems } = await newPage();
  await page.goto(WEB + "/login", { waitUntil: "networkidle" });
  await page.fill("#email", "tenant@demo.test"); await page.fill("#password", "password123");
  await page.click('button[type="submit"]');
  await page.waitForTimeout(2500);
  await page.goto(WEB + "/account", { waitUntil: "networkidle" });
  const add = page.getByRole("button", { name: /Service Provider/ }).first();
  const haveAdd = (await add.count()) > 0;
  if (haveAdd) await add.click();
  await page.waitForTimeout(800);
  ok("adding a role opens the verification step with a date-of-birth field and the English note", haveAdd && (await page.locator("#trust-dob").count()) === 1 && /translated and attested into English/.test(await bodyText(page)), `add button found: ${haveAdd}`);
  await page.screenshot({ path: SHOTS + "/ident-addrole.png", fullPage: true });
  ok("no page errors", problems.pageErrors.length === 0 && problems.consoleErrors.length === 0, JSON.stringify(problems));
  await ctx.close();
}

section("6. Profile: the name is locked once a role is verified");
{
  const { ctx, page, problems } = await newPage();
  await page.goto(WEB + "/login", { waitUntil: "networkidle" });
  await page.fill("#email", "landlord@demo.test"); await page.fill("#password", "password123");
  await page.click('button[type="submit"]');
  await page.waitForURL(/dashboard/, { timeout: 15000 });
  await page.goto(WEB + "/account", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Edit profile" }).click();
  ok("verified account: the name field is disabled with an explanation", (await page.locator("#profile-name").isDisabled()) && /already be?en checked against your ID|has been checked against your ID/.test(await bodyText(page)));
  await page.screenshot({ path: SHOTS + "/ident-profile-locked.png" });
  await page.getByRole("button", { name: "Cancel" }).click();
  await ctx.close();
  // An account whose only role is still under review can still edit its name.
  const second = await newPage();
  await second.page.goto(WEB + "/login", { waitUntil: "networkidle" });
  await second.page.fill("#email", "ui-tolu@t.test"); await second.page.fill("#password", "Password123!");
  await second.page.click('button[type="submit"]');
  await second.page.waitForTimeout(2500);
  await second.page.goto(WEB + "/account", { waitUntil: "networkidle" });
  await second.page.getByRole("button", { name: "Edit profile" }).click();
  ok("account still under review: the name field is editable", await second.page.locator("#profile-name").isEnabled());
  await second.page.fill("#profile-name", "Tolu Bello-Ade");
  await second.page.getByRole("button", { name: "Save changes" }).click();
  await second.page.waitForTimeout(1500);
  ok("and the change is saved", (await prisma.user.findUnique({ where: { email: "ui-tolu@t.test" } }))?.name === "Tolu Bello-Ade");
  ok("no page errors", problems.pageErrors.length + second.problems.pageErrors.length === 0);
  await second.ctx.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
await browser.close(); await prisma.$disconnect();
process.exit(fail ? 1 : 0);
