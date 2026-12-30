// Error monitoring (Sentry): what the API sends, what it must NOT send, and that it never gets in the way.
// Nothing real is contacted: the API is started with a DSN that points at a fake Sentry ingest server
// (tests/fakes/sentry.js) running inside this test, and the assertions read the bytes that arrive there.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const apiDir = path.resolve(import.meta.dirname, "..");
const require = createRequire(path.join(apiDir, "package.json"));
const { startFakeSentry } = require("./tests/fakes/sentry.js");
const scrub = require("./src/lib/sentry-scrub.js");

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
const section = (t) => console.log(`\n=== ${t} ===`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- helpers --------------------------------------------------------------------------------------------------------
const baseEnv = { ...process.env, NODE_ENV: "development", SENTRY_DSN_API: "", SENTRY_ENVIRONMENT: "" };
function run(file, env, args = []) {
  const child = spawn(process.execPath, [file, ...args], { cwd: apiDir, env: { ...baseEnv, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const proc = { child, out: "", exit: null, exited: new Promise((r) => child.on("exit", (code) => { proc.exit = code; r(code); })) };
  child.stdout.on("data", (d) => (proc.out += d));
  child.stderr.on("data", (d) => (proc.out += d));
  return proc;
}
async function waitHealthy(port, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).status === 200) return true; } catch { /* not yet */ }
    await sleep(300);
  }
  return false;
}
const stop = async (proc) => { if (proc.exit === null) { proc.child.kill(); await proc.exited; } };

// =====================================================================================================================
section("scrubber: pure functions");
const R = scrub.redactText;
ok("JWT redacted", !/eyJhbGciOi/.test(R("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij failed")));
ok("Bearer token redacted", !/abc123def456/.test(R("header was Bearer abc123def456.xyz")));
ok("Paystack keys redacted (secret and public, test and live)", !/(sk|pk)_(test|live)_/.test(R("sk_test_ABCDEF123456 pk_live_ZZZ999888 sk_live_QQQ111222")));
ok("e-mail address redacted", !/@/.test(R("no such user someone@example.com found")));
ok("phone numbers redacted (+234 and 0801 forms)", !/\d{7}/.test(R("sent to +2348012345678 and 08012345678 and +234 801 234 5678")));
ok("long hex tokens redacted", !/[0-9a-f]{32}/.test(R("refresh " + "ab12".repeat(24))));
ok("database host in a Prisma connection error redacted", !/db\.internal/.test(R("Please make sure your database server is running at `db.internal:5432`.")));
ok("database URLs redacted", !/postgres/.test(R("cannot connect to postgresql://user:pw@db.example.com:5432/app")));
ok("a date is not mistaken for a phone number", R("started 2026-12-26 at 10:00") === "started 2026-12-26 at 10:00");
ok("ordinary text is left alone", R("Cannot read properties of undefined (reading 'id')") === "Cannot read properties of undefined (reading 'id')");

const prismaMsg = "Invalid `prisma.user.create()` invocation in /app/src/routes/auth.routes.js:120:34\n\n  117 const user = await prisma.user.create({\n→ 120   data: {\n    email: \"private@example.com\",\n    phone: \"+2348012345678\",\n    passwordHash: \"$2b$10$abcdefghijklmnopqrstuv\"\n  }\n\nUnique constraint failed on the fields: (`email`)";
const trimmed = scrub.trimPrismaMessage(prismaMsg);
ok("Prisma message keeps what failed and why", /prisma\.user\.create/.test(trimmed) && /Unique constraint failed on the fields: \(`email`\)/.test(trimmed), trimmed);
ok("Prisma message loses the data being written", !/private@example|2348012345678|\$2b\$/.test(trimmed));

const q = scrub.scrubQueryString("token=SECRETVALUE&page=2&state=Lagos&otp=123456");
ok("query string: unknown parameter values filtered, listing filters kept", q === "token=[Filtered]&page=2&state=Lagos&otp=[Filtered]", q);
ok("URL: query scrubbed and fragment dropped", scrub.scrubUrl("https://api.example.com/trust/email/verify?token=abc#frag") === "https://api.example.com/trust/email/verify?token=[Filtered]");

const req = scrub.scrubRequest({
  method: "POST", url: "http://x/auth/login?token=zzz", data: "{\"password\":\"p\"}", cookies: { nh_refresh: "r" },
  headers: { Authorization: "Bearer a.b.c", Cookie: "nh_refresh=r", "X-Paystack-Signature": "sig", "X-Forwarded-For": "1.2.3.4", "User-Agent": "UA", "Content-Type": "application/json" },
});
ok("request: body and cookies removed", req.data === undefined && req.cookies === undefined);
ok("request: only allowlisted headers survive", Object.keys(req.headers).sort().join() === "content-type,user-agent", Object.keys(req.headers).join());

const ev = scrub.scrubEvent({
  user: { ip_address: "1.2.3.4", email: "a@b.com" },
  contexts: { trace: { trace_id: "abc" }, runtime: { name: "node" }, somethingNew: { who: "someone" } },
  breadcrumbs: [{ category: "console", message: "log a@b.com" }, { category: "http", message: "GET https://api.paystack.co/x", data: { url: "https://api.paystack.co/transaction/verify/abc?trxref=1", method: "GET", status_code: 200 } }],
  extra: { password: "p", note: "mail me at z@z.com", nested: { authorization: "Bearer q" } },
  exception: { values: [{ type: "Error", value: "failed for a@b.com", stacktrace: { frames: [{ filename: "x.js", vars: { password: "p" } }] } }] },
});
ok("event: user (and so the IP address) removed", ev.user === undefined);
ok("event: unknown contexts dropped, known ones kept", ev.contexts.somethingNew === undefined && ev.contexts.trace.trace_id === "abc" && ev.contexts.runtime.name === "node");
ok("event: console breadcrumbs dropped, HTTP ones kept without the query string", ev.breadcrumbs.length === 1 && ev.breadcrumbs[0].data.url === "https://api.paystack.co/transaction/verify/abc");
ok("event: sensitive keys and e-mails in extra data filtered", ev.extra.password === "[Filtered]" && ev.extra.nested.authorization === "[Filtered]" && !/z@z\.com/.test(ev.extra.note));
ok("event: exception message redacted, local variables stripped from frames", !/a@b\.com/.test(ev.exception.values[0].value) && ev.exception.values[0].stacktrace.frames[0].vars === undefined);
ok("scrubbing never throws on odd input", [null, undefined, 5, "x", [], {}].every((v) => { try { scrub.scrubEvent(v); scrub.scrubBreadcrumb(v); return true; } catch { return false; } }));

// =====================================================================================================================
section("the real API with monitoring on: a 500 reaches Sentry, scrubbed");
const fake = await startFakeSentry();
const SECRETS = {
  password: "Hunter2-VerySecret-Pw",
  email: "private.person@example.com",
  phone: "+2348012345678",
  bearer: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXR1c2VyIn0.SIGNATUREPARTxyz",
  refresh: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08".repeat(1),
  sig: "paystacksignature0123456789abcdef",
  ip: "203.0.113.77",
  queryToken: "QUERYTOKENVALUE123",
  card: "4084084084084081",
};
// A dead database (nothing listens on port 1) makes any route that touches the DB fail with a real Prisma error.
const api = run("src/server.js", { PORT: "4002", DATABASE_URL: "postgresql://sentrytestdbuser:sentrytestdbpw@127.0.0.1:1/none?connect_timeout=2", SENTRY_DSN_API: fake.dsn, SENTRY_ENVIRONMENT: "sentrytest" });
const up = await waitHealthy(4002);
ok("API boots with a DSN configured", up, up ? "" : api.out.slice(-400));

const hit = (path, init = {}) => fetch(`http://127.0.0.1:4002${path}`, init).then(async (r) => ({ status: r.status, body: await r.text() })).catch((e) => ({ status: 0, body: String(e) }));
const login = await hit(`/auth/login?token=${SECRETS.queryToken}&page=2`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    authorization: `Bearer ${SECRETS.bearer}`,
    cookie: `nh_refresh=${SECRETS.refresh}; other=1`,
    "x-paystack-signature": SECRETS.sig,
    "x-forwarded-for": SECRETS.ip,
  },
  body: JSON.stringify({ email: SECRETS.email, password: SECRETS.password, phone: SECRETS.phone, cardNumber: SECRETS.card }),
});
ok("the failing request still answers 500 'Something went wrong.' (monitoring changes nothing for the visitor)", login.status === 500 && /Something went wrong/.test(login.body), `status=${login.status} ${login.body.slice(0, 80)}`);
for (let i = 0; i < 30 && fake.events().length === 0; i++) await sleep(300);
const events = fake.events();
ok("exactly one error event reached the (fake) Sentry", events.length === 1, `events=${events.length}`);
const raw = fake.raw().join("\n");
const e = events[0] ?? {};
ok("event says what failed (an exception with a stack trace)", Array.isArray(e.exception?.values) && e.exception.values[0].stacktrace?.frames?.length > 0);
ok("event is tagged with the configured environment", e.environment === "sentrytest");
ok("event names the route and method", e.request?.method === "POST" && /\/auth\/login/.test(e.request?.url ?? ""), `${e.request?.method} ${e.request?.url}`);

section("nothing sensitive is anywhere in what was sent");
for (const [name, value] of Object.entries(SECRETS)) ok(`not present: ${name}`, !raw.includes(value));
ok("no request body", e.request?.data === undefined);
ok("no cookies", e.request?.cookies === undefined && !/nh_refresh/.test(raw));
ok("no authorization / signature / forwarded-for headers", !Object.keys(e.request?.headers ?? {}).some((h) => /authori|cookie|signature|forwarded|real-ip/i.test(h)), Object.keys(e.request?.headers ?? {}).join());
ok("no user object / IP address", e.user === undefined);
ok("the query string keeps its shape, loses the token", /token=\[Filtered\]/.test(e.request?.query_string ?? "") && /page=2/.test(e.request?.query_string ?? ""), e.request?.query_string);
ok("no database credentials anywhere in what was sent", !/sentrytestdbuser|sentrytestdbpw/.test(raw));
ok("no database host in the error message", !/127\.0\.0\.1:1/.test(JSON.stringify(e.exception?.values?.map((v) => v.value))), JSON.stringify(e.exception?.values?.map((v) => v.value)).slice(0, 200));
ok("no local variable values in stack frames", !e.exception.values.some((v) => v.stacktrace.frames.some((f) => f.vars)));
ok("no console breadcrumbs", !(e.breadcrumbs ?? []).some((b) => b.category === "console"));

section("things that are NOT server errors are not reported");
fake.clear();
const badJson = await hit("/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
ok("malformed JSON -> 400 as before", badJson.status === 400, `status=${badJson.status}`);
const notFound = await hit("/no/such/route");
ok("unknown route -> 404 as before", notFound.status === 404, `status=${notFound.status}`);
const badSig = await hit("/webhooks/paystack", { method: "POST", headers: { "content-type": "application/json", "x-paystack-signature": "wrong" }, body: JSON.stringify({ event: "charge.success", data: { customer: { email: SECRETS.email } } }) });
ok("webhook with a bad signature -> 401 as before", badSig.status === 401, `status=${badSig.status}`);
const unauth = await hit("/auth/me");
ok("missing token -> 401 as before", unauth.status === 401, `status=${unauth.status}`);
const probeOff = await hit("/__sentry-probe", { method: "POST", headers: { "x-sentry-probe-key": "x".repeat(40) } });
ok("error probe without SENTRY_PROBE_KEY set -> plain 404", probeOff.status === 404, `status=${probeOff.status}`);
await sleep(1500);
ok("none of those produced a Sentry event", fake.events().length === 0, `events=${fake.events().length}`);
ok("the API is still up after errors", (await hit("/health")).status === 200);
await stop(api);
await fake.close();

// =====================================================================================================================
section("the production error probe (/__sentry-probe) works only with the right key");
const PROBE_KEY = "probe-key-for-sentrytest-0123456789abcdef";
const fakeP = await startFakeSentry();
const probeApi = run("src/server.js", { PORT: "4002", DATABASE_URL: "postgresql://sentrytestdbuser:sentrytestdbpw@127.0.0.1:1/none?connect_timeout=2", SENTRY_DSN_API: fakeP.dsn, SENTRY_PROBE_KEY: PROBE_KEY });
ok("API boots with SENTRY_PROBE_KEY set", await waitHealthy(4002), probeApi.out.slice(-300));
const pNoKey = await hit("/__sentry-probe", { method: "POST" });
ok("no key header -> 404", pNoKey.status === 404, `status=${pNoKey.status}`);
const pWrong = await hit("/__sentry-probe", { method: "POST", headers: { "x-sentry-probe-key": PROBE_KEY + "x" } });
ok("wrong key -> 404", pWrong.status === 404, `status=${pWrong.status}`);
const pGet = await hit("/__sentry-probe", { headers: { "x-sentry-probe-key": PROBE_KEY } });
ok("GET with the right key -> 404 (POST only)", pGet.status === 404, `status=${pGet.status}`);
await sleep(1000);
ok("none of those produced a Sentry event", fakeP.events().length === 0, `events=${fakeP.events().length}`);
const pRight = await hit("/__sentry-probe", { method: "POST", headers: { "x-sentry-probe-key": PROBE_KEY } });
ok("right key -> the usual 500", pRight.status === 500 && /Something went wrong/.test(pRight.body), `status=${pRight.status} ${pRight.body.slice(0, 80)}`);
for (let i = 0; i < 20 && fakeP.events().length === 0; i++) await sleep(250);
const pEv = fakeP.events()[0] ?? {};
const pVal = pEv.exception?.values?.[0]?.value ?? "";
ok("the probe error reached Sentry once", fakeP.events().length === 1, `events=${fakeP.events().length}`);
ok("it is a Prisma error from the probe route", /prisma/i.test(pVal) && /__sentry-probe/.test(pEv.request?.url ?? ""), pVal.slice(0, 120));
ok("the probe key is not in the event", !fakeP.raw().join("\n").includes(PROBE_KEY));
ok("the DB credentials are not in the event", !/sentrytestdbuser|sentrytestdbpw/.test(fakeP.raw().join("\n")));
ok("the API is still up after the probe", (await hit("/health")).status === 200);
await stop(probeApi);
const shortKey = run("src/server.js", { PORT: "4002", DATABASE_URL: "postgresql://nobody:pw@127.0.0.1:1/none", SENTRY_PROBE_KEY: "too-short" });
await waitHealthy(4002);
const pShort = await hit("/__sentry-probe", { method: "POST", headers: { "x-sentry-probe-key": "too-short" } });
ok("a key under 32 characters keeps the probe off -> 404", pShort.status === 404, `status=${pShort.status}`);
await stop(shortKey);
await fakeP.close();

// =====================================================================================================================
section("monitoring off or broken never stops the API from booting");
const noDsn = run("src/server.js", { PORT: "4002", DATABASE_URL: "postgresql://nobody:pw@127.0.0.1:1/none", SENTRY_DSN_API: "" });
ok("boots with SENTRY_DSN_API unset/blank", await waitHealthy(4002), noDsn.out.slice(-300));
ok("logs one clear warning", /\[sentry\] SENTRY_DSN_API is not set/.test(noDsn.out), noDsn.out.slice(0, 200));
const err500 = await hit("/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.com", password: "x" }) });
ok("a 500 is still answered normally with monitoring off", err500.status === 500 && /Something went wrong/.test(err500.body), `status=${err500.status}`);
await stop(noDsn);

const badDsn = run("src/server.js", { PORT: "4002", DATABASE_URL: "postgresql://nobody:pw@127.0.0.1:1/none", SENTRY_DSN_API: "this is not a dsn" });
ok("boots even with a malformed DSN", await waitHealthy(4002), badDsn.out.slice(-300));
const err500b = await hit("/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.com", password: "x" }) });
ok("and still answers errors normally", err500b.status === 500, `status=${err500b.status}`);
await stop(badDsn);

const deadDsn = run("src/server.js", { PORT: "4002", DATABASE_URL: "postgresql://nobody:pw@127.0.0.1:1/none", SENTRY_DSN_API: "http://key@127.0.0.1:1/1" });
ok("boots when Sentry itself is unreachable", await waitHealthy(4002), deadDsn.out.slice(-300));
const err500c = await hit("/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.com", password: "x" }) });
ok("and a 500 is answered promptly, not held up by the unreachable Sentry", err500c.status === 500, `status=${err500c.status}`);
await stop(deadDsn);

// =====================================================================================================================
section("crashes: reported, and the process dies exactly as it did before monitoring");
const fake2 = await startFakeSentry();
const crash = async (mode, dsn) => {
  const p = run("tests/sentry-crash-probe.cjs", { SENTRY_DSN_API: dsn, PROBE_MODE: mode });
  const code = await Promise.race([p.exited, sleep(15000).then(() => "timeout")]);
  if (code === "timeout") await stop(p);
  return { code, out: p.out };
};
for (const mode of ["rejection", "exception"]) {
  const withSentry = await crash(mode, fake2.dsn);
  await sleep(300);
  const evs = fake2.events();
  ok(`unhandled ${mode}: reported to Sentry`, evs.length === 1 && /crash probe/.test(JSON.stringify(evs[0].exception ?? {})), `events=${evs.length} exit=${withSentry.code}`);
  ok(`unhandled ${mode}: marked as unhandled by Sentry`, evs[0]?.exception?.values?.[0]?.mechanism?.handled === false);
  // (Checked on the error message itself: the event also carries the probe's own source lines as code context.)
  ok(`unhandled ${mode}: e-mail address inside the message is redacted`, evs.length === 1 && !/crash\.person@example\.com/.test(JSON.stringify(evs[0].exception.values.map((v) => v.value))) && /\[email\]/.test(JSON.stringify(evs[0].exception.values.map((v) => v.value))));
  ok(`unhandled ${mode}: process still exits with a failure code`, typeof withSentry.code === "number" && withSentry.code !== 0, `exit=${withSentry.code}`);
  fake2.clear();
  const without = await crash(mode, "");
  ok(`unhandled ${mode}: same exit code as with monitoring off (behaviour unchanged)`, without.code === withSentry.code, `with=${withSentry.code} without=${without.code}`);
}
await fake2.close();

section("outgoing calls (Paystack, Twilio, Brevo, S3) carry no Sentry headers");
const http = require("http");
let seenHeaders = null;
const echo = http.createServer((q, s) => { seenHeaders = q.headers; s.end("{}"); });
await new Promise((r) => echo.listen(0, "127.0.0.1", r));
const fake3 = await startFakeSentry();
const out = run("tests/sentry-crash-probe.cjs", { SENTRY_DSN_API: fake3.dsn, PROBE_MODE: "fetch", PROBE_URL: `http://127.0.0.1:${echo.address().port}/transaction/verify/x` });
await Promise.race([out.exited, sleep(10000)]);
ok("an outgoing request was made with monitoring on", seenHeaders !== null, out.out.slice(-200));
ok("no sentry-trace / baggage header on it (no Sentry key or environment handed to third parties)", seenHeaders && !("sentry-trace" in seenHeaders) && !("baggage" in seenHeaders), JSON.stringify(Object.keys(seenHeaders ?? {})));
echo.close(); await fake3.close();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
