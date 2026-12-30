// Error monitoring in the browser: errors are reported, and nothing sensitive goes with them.
// Runs against the local production build, which the runner requires to be built with
// NEXT_PUBLIC_SENTRY_DSN_FRONTEND pointing at the FAKE Sentry ingest (:4030). Nothing real is contacted;
// the checks read exactly what the browser sent to the fake.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const WEB = "http://localhost:3000";
const API = `http://localhost:${process.env.API_PORT ?? 4000}`;
const FAKE = process.env.FAKE_SENTRY_URL ?? "http://127.0.0.1:4030";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
const section = (t) => console.log(`\n=== ${t} ===`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const reset = () => fetch(FAKE + "/__reset", { method: "POST" });
const received = async () => (await fetch(FAKE + "/__events")).json();
async function waitForEvents(n, ms = 10000) {
  const end = Date.now() + ms;
  let got = await received();
  while (got.events.length < n && Date.now() < end) { await sleep(250); got = await received(); }
  return got;
}

const SECRET = {
  resetToken: "c0ffee" + "1234567890abcdef".repeat(3),
  email: "secret.person@example.com",
  password: "Hunter2-Browser-Secret",
  reference: "NHREF-SECRET-REF-778899",
  phone: "+2348098765432",
};

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const cspViolations = [];
page.on("console", (m) => { if (/Content Security Policy|Refused to connect/i.test(m.text())) cspViolations.push(m.text()); });
const apiRequestHeaders = [];
page.on("request", (r) => { if (r.url().startsWith(API)) apiRequestHeaders.push(r.headers()); });
const throwInPage = (message) => page.evaluate((m) => { setTimeout(() => { throw new Error(m); }, 0); }, message);

// ---------------------------------------------------------------------------------------------------------------------
section("an uncaught error on a page with a secret in its URL");
await reset();
await page.goto(`${WEB}/reset-password?token=${SECRET.resetToken}`, { waitUntil: "networkidle" });
await throwInPage(`sentryui probe one for ${SECRET.email} at ${SECRET.phone}`);
let got = await waitForEvents(1);
const ev1 = got.events.find((e) => /sentryui probe one/.test(JSON.stringify(e.exception ?? {})));
ok("the error reached the (fake) Sentry", !!ev1, `events=${got.events.length}`);
const raw1 = got.raw.join("\n");
ok("event has the exception and a stack trace", ev1?.exception?.values?.[0]?.stacktrace?.frames?.length > 0);
ok("event is marked as unhandled", ev1?.exception?.values?.[0]?.mechanism?.handled === false);
ok("event names the page, with the token value filtered", /\/reset-password\?token=\[Filtered\]/.test(ev1?.request?.url ?? ""), ev1?.request?.url);
ok("the reset token appears nowhere in what was sent", !raw1.includes(SECRET.resetToken) && !raw1.includes(SECRET.resetToken.slice(0, 20)));
ok("e-mail and phone in the error message are redacted", !raw1.includes(SECRET.email) && !raw1.includes(SECRET.phone) && /\[email\]/.test(ev1?.exception?.values?.[0]?.value ?? ""), ev1?.exception?.values?.[0]?.value);
ok("no user object / IP address in the event", ev1 && ev1.user === undefined);
ok("only the user-agent style headers are sent (no Referer)", ev1 && Object.keys(ev1.request?.headers ?? {}).every((h) => /^(user-agent|accept|accept-language|content-type|host)$/i.test(h)), Object.keys(ev1?.request?.headers ?? {}).join());
ok("no console breadcrumbs", ev1 && !(ev1.breadcrumbs ?? []).some((b) => b.category === "console"));
ok("Session Replay is not running (no replay data in any envelope)", !got.itemTypes.some((t) => /replay/.test(t)), [...new Set(got.itemTypes)].join());
ok("the SDK in the page has no Replay integration", ev1 && !(ev1.sdk?.integrations ?? []).some((i) => /replay/i.test(i)), (ev1?.sdk?.integrations ?? []).join(","));

// ---------------------------------------------------------------------------------------------------------------------
section("what was typed into a form never leaves the browser");
await reset();
await page.goto(`${WEB}/login`, { waitUntil: "networkidle" });
await page.fill("#email", SECRET.email);
await page.fill("#password", SECRET.password);
await page.click("#password");
await throwInPage("sentryui probe two after typing");
got = await waitForEvents(1);
const ev2 = got.events.find((e) => /sentryui probe two/.test(JSON.stringify(e.exception ?? {})));
ok("the error reached the (fake) Sentry", !!ev2, `events=${got.events.length}`);
const raw2 = got.raw.join("\n");
ok("the typed password is nowhere in what was sent", !raw2.includes(SECRET.password));
ok("the typed e-mail is nowhere in what was sent", !raw2.includes(SECRET.email));
ok("the click is recorded as an element only (context, never what was typed)", ev2 && (ev2.breadcrumbs ?? []).some((b) => b.category === "ui.click") && !(ev2.breadcrumbs ?? []).some((b) => /Hunter2|secret\.person/.test(JSON.stringify(b))), JSON.stringify((ev2?.breadcrumbs ?? []).filter((b) => b.category?.startsWith("ui")).map((b) => b.message)).slice(0, 200));

// ---------------------------------------------------------------------------------------------------------------------
section("payment references and navigation history are filtered");
await reset();
await page.goto(`${WEB}/dashboard/subscription/return?reference=${SECRET.reference}&trxref=${SECRET.reference}`, { waitUntil: "networkidle" });
await page.goto(`${WEB}/search?state=Lagos&page=1`, { waitUntil: "networkidle" });
await page.evaluate(() => { Promise.reject(new Error("sentryui probe three, a rejected promise")); });
got = await waitForEvents(1);
const ev3 = got.events.find((e) => /sentryui probe three/.test(JSON.stringify(e.exception ?? {})));
ok("an unhandled promise rejection is reported", !!ev3, `events=${got.events.length}`);
const raw3 = got.raw.join("\n");
ok("the Paystack reference is nowhere in what was sent (URL, breadcrumbs)", !raw3.includes(SECRET.reference));
ok("harmless search filters are kept for context", /state=Lagos/.test(ev3?.request?.url ?? ""), ev3?.request?.url);
const fetchCrumbs = (ev3?.breadcrumbs ?? []).filter((b) => b.category === "fetch" || b.category === "xhr");
ok("API calls appear as breadcrumbs (method, URL, status) for context", fetchCrumbs.length > 0, `${fetchCrumbs.length} fetch breadcrumbs`);
ok("no request or response bodies in any breadcrumb", !fetchCrumbs.some((b) => b.data && ("request_body" in b.data || "response_body" in b.data || "body" in b.data)));

// ---------------------------------------------------------------------------------------------------------------------
section("monitoring stays out of the way");
ok("no Content-Security-Policy violation sending to the ingest host", cspViolations.length === 0, cspViolations.slice(0, 2).join(" | "));
ok("requests to the API were made", apiRequestHeaders.length > 0, `${apiRequestHeaders.length}`);
ok("no sentry-trace / baggage headers added to API requests", !apiRequestHeaders.some((h) => "sentry-trace" in h || "baggage" in h));
await reset();
await page.goto(`${WEB}/`, { waitUntil: "networkidle" });
await page.goto(`${WEB}/search`, { waitUntil: "networkidle" });
await sleep(1500);
got = await received();
ok("session pings (crash-free-session counts) carry no user or IP address", !got.raw.some((r) => /ip_address|"did"|"user"/.test(r)), got.raw.filter((r) => /ip_address|"did"|"user"/.test(r)).join(" ").slice(0, 200));
ok("ordinary browsing sends no error events", got.events.length === 0, got.events.map((e) => e.exception?.values?.[0]?.value).join(" | "));

await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
