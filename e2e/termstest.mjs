// Real-browser check of /terms on the local production build (next start :3000).
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const WEB = "http://localhost:3000";
const ROOT = (import.meta.dirname + "/..");
const SHOTS = (process.env.SHOTS_DIR ?? import.meta.dirname + "/.shots");
fs.mkdirSync(SHOTS, { recursive: true });

// The source text exactly as stored in the repo.
const src = fs.readFileSync(`${ROOT}/src/lib/terms-text.ts`, "utf8");
const TEXT = src.slice(src.indexOf("`") + 1, src.lastIndexOf("`")).replace(/\r\n/g, "\n");
const norm = (s) => s.replace(/\s+/g, " ").trim();

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const open = async (w, h) => {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|ERR_CONNECTION_REFUSED/.test(m.text())) problems.push(m.text()); });
  return { ctx, page, problems };
};

console.log("=== Content ===");
{
  const { ctx, page, problems } = await open(1280, 900);
  await page.goto(WEB + "/terms", { waitUntil: "networkidle" });
  const doc = page.locator("h1").locator("xpath=..");
  const rendered = norm(await doc.innerText());
  ok("page title", (await page.title()) === "Terms and Conditions | NextHome", await page.title());
  ok("one h1 'Terms and Conditions'", (await page.locator("h1").allInnerTexts()).join("|") === "Terms and Conditions");
  ok("the rendered page is word for word the stored text (whitespace aside)", rendered === norm("Terms and Conditions " + TEXT), `${rendered.length} vs ${norm(TEXT).length + 21} chars`);
  if (rendered !== norm("Terms and Conditions " + TEXT)) {
    const want = norm("Terms and Conditions " + TEXT);
    let i = 0; while (i < want.length && want[i] === rendered[i]) i++;
    console.log("  first difference at", i, "\n  want:", want.slice(i - 40, i + 80), "\n  got: ", rendered.slice(i - 40, i + 80));
  }
  const headings = await page.locator("h2").allInnerTexts();
  const wantHeadings = TEXT.split("\n").filter((l) => /^\d{1,2}\. \S/.test(l));
  ok("12 section headings, in order, as written", JSON.stringify(headings) === JSON.stringify(wantHeadings) && headings.length === 12, headings.join(" | "));
  const numbers = (await doc.locator("p span.font-semibold").allInnerTexts());
  const wantNumbers = TEXT.split("\n").map((l) => /^(\d+(?:\.\d+)+\.|\([a-z]\))(?:\s|$)/.exec(l)?.[1]).filter(Boolean);
  ok("every clause number rendered, in order", JSON.stringify(numbers) === JSON.stringify(wantNumbers), `${numbers.length} clauses`);
  const emails = await doc.locator('a[href^="mailto:"]').evaluateAll((as) => as.map((a) => [a.getAttribute("href"), a.textContent]));
  const wantEmails = TEXT.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g);
  ok("every email address is a mailto link with its text unchanged", emails.length === wantEmails.length && emails.every(([h, t], i) => t === wantEmails[i] && h === `mailto:${wantEmails[i]}`), `${emails.length} links`);
  ok("address lines stay together under clause 1.1", (await page.locator("p.mt-1").first().innerText()).split("\n").length === 5);
  ok("no old placeholders left on the page", (await doc.locator("mark").count()) === 0 && !/CLIENT TO CONFIRM/.test(rendered));
  ok("no page errors", problems.length === 0, problems.join(" | "));
  await page.screenshot({ path: `${SHOTS}/terms-desktop-top.png` });
  await page.locator("h2", { hasText: "5. Upgrading your account" }).scrollIntoViewIfNeeded();
  await page.locator("p", { hasText: "5.12.4.1.2." }).scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, -250));
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/terms-desktop-nested.png` });
  await page.locator("p", { hasText: "10.2." }).first().scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, -150));
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/terms-desktop-10-2.png` });
  await ctx.close();
}

console.log("\n=== Layout at tablet and phone widths ===");
for (const [label, w, h] of [["tablet", 820, 1100], ["phone", 390, 844]]) {
  const { ctx, page, problems } = await open(w, h);
  await page.goto(WEB + "/terms", { waitUntil: "networkidle" });
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  ok(`${label}: no horizontal scroll`, over <= 0, `overflow ${over}px`);
  const clipped = await page.evaluate(() => [...document.querySelectorAll("h1 ~ div p")].filter((p) => p.getBoundingClientRect().right > window.innerWidth + 1).length);
  ok(`${label}: no clause runs off the screen`, clipped === 0, `${clipped} clipped`);
  ok(`${label}: no page errors`, problems.length === 0, problems.join(" | "));
  await page.locator("p", { hasText: "5.12.4.1.2." }).scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, -250));
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/terms-${label}-nested.png` });
  if (label === "phone") { await page.evaluate(() => window.scrollTo(0, 0)); await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/terms-phone-top.png` }); }
  await ctx.close();
}

console.log("\n=== Links to the page, and nothing else disturbed ===");
{
  const { ctx, page } = await open(1280, 900);
  await page.goto(WEB + "/", { waitUntil: "networkidle" });
  await page.locator("footer").getByRole("link", { name: "Terms", exact: true }).click();
  await page.waitForURL(/\/terms$/);
  ok("footer 'Terms' link opens /terms", page.url().endsWith("/terms") && (await page.locator("h1").innerText()) === "Terms and Conditions");
  await page.goto(WEB + "/register", { waitUntil: "networkidle" });
  await page.getByRole("checkbox", { name: /Renter/ }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  const link = page.getByRole("link", { name: "Terms of Service" });
  await link.first().waitFor({ timeout: 10000 });
  ok("register page already links to /terms (unchanged)", (await link.count()) === 1 && (await link.getAttribute("href")) === "/terms");
  const checkboxesBefore = await page.locator('input[type="checkbox"]').count();
  console.log(`INFO  checkboxes on the register page: ${checkboxesBefore}`);
  for (const p of ["/privacy", "/help", "/listings", "/"]) {
    const r = await page.goto(WEB + p, { waitUntil: "networkidle" });
    ok(`${p} still loads`, r.status() === 200);
  }
  await ctx.close();
}

await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
