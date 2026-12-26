// Paystack payments: checkout, signed webhooks, idempotency, subscription. LOCAL ONLY
// (nexthome_deltest, API :4001). Talks to Paystack's real TEST-mode API for initialize/verify;
// webhooks are replayed locally with a correctly computed signature (Paystack can't reach localhost).
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
const API_DIR = (import.meta.dirname + "/..");
const require = createRequire(API_DIR + "/package.json");
const { PrismaClient } = require("@prisma/client");
const dotenv = require("dotenv");
const API_LOG = (process.env.TEST_API_LOG ?? import.meta.dirname + "/.tmp/deltest-api.log");
const DB_URL = "postgresql://postgres:postgres@localhost:5432/nexthome_deltest";
const BASE = "http://localhost:4001";
const prisma = new PrismaClient({ datasourceUrl: DB_URL });
// The secret is only used to SIGN test webhooks, exactly as Paystack would. It is never printed.
const env = process.env;
const SECRET = env.PAYSTACK_SECRET_KEY, PUBLIC = env.PAYSTACK_PUBLIC_KEY;
if (!SECRET || !PUBLIC) { console.error("PAYSTACK_* keys missing from the environment (the runner sets them)"); process.exit(1); }

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
const call = async (method, path, { token, body, base = BASE } = {}) => {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const sign = (raw, secret = SECRET) => crypto.createHmac("sha512", secret).update(raw).digest("hex");
// POST a webhook: raw bytes + header exactly as Paystack would send them.
const webhook = async (rawBody, headers = {}, base = BASE) => {
  const res = await fetch(base + "/webhooks/paystack", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: rawBody });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const signed = (event, base = BASE) => { const raw = JSON.stringify(event); return webhook(raw, { "x-paystack-signature": sign(raw) }, base); };
// A realistic charge.success (shape from Paystack's webhook docs) for one of our references.
let txId = 302961;
const chargeSuccess = (reference, over = {}) => ({
  event: "charge.success",
  data: {
    id: ++txId, domain: "test", status: "success", reference, amount: 500000, message: null,
    gateway_response: "Successful", paid_at: new Date().toISOString(), created_at: new Date().toISOString(), channel: "card", currency: "NGN",
    ip_address: "41.242.49.37", metadata: { plan: "monthly" }, fees: 7500, fees_split: null,
    customer: { id: 68324, first_name: null, last_name: null, email: "someone@example.com", customer_code: "CUS_test", phone: null, metadata: null, risk_action: "default" },
    authorization: { authorization_code: "AUTH_test", bin: "408408", last4: "4081", exp_month: "12", exp_year: "2030", channel: "card", card_type: "visa ", bank: "TEST BANK", country_code: "NG", brand: "visa", reusable: true, signature: "SIG_test" },
    plan: {}, subaccount: {}, split: {}, order_id: null, paidAt: new Date().toISOString(), requested_amount: 500000,
    ...over,
  },
});
const login = async (email) => (await call("POST", "/auth/login", { body: { email, password: "password123" } })).json.accessToken;
const userOf = (email) => prisma.user.findUnique({ where: { email } });
const snapshot = async () => JSON.stringify([await prisma.payment.findMany({ orderBy: { id: "asc" } }), await prisma.subscription.findMany({ orderBy: { id: "asc" } })]);
const DAY = 864e5;

// Plans are for landlord accounts, and Paystack rejects the seed data's ".test" addresses, so each paying
// account is a freshly registered landlord with an example.com email.
let regN = 0;
const newLandlord = async (label) => {
  const email = `pay-${label}@example.com`;
  const r = await call("POST", "/auth/register", { body: { name: `Payer ${label}`, email, phone: `+23471110${String(++regN).padStart(5, "0")}`, password: "password123", motherMaidenName: "M", dateOfBirth: "1990-05-17", roles: ["landlord"] } });
  if (r.status !== 201) throw new Error("register failed " + r.status);
  return { user: await userOf(email), token: r.json.accessToken, email };
};
const A = await newLandlord("a"), B = await newLandlord("b"), C = await newLandlord("c"), D = await newLandlord("d"), E = await newLandlord("e"), F = await newLandlord("f");
const tenant = A.user, landlord = B.user, tTok = A.token, lTok = B.token;

console.log("\n=== 1. Starting a payment (POST /payments/initialize) ===");
const noAuth = await call("POST", "/payments/initialize", { body: {} });
ok("needs a signed-in user (401)", noAuth.status === 401);
const tenantOnly = await call("POST", "/auth/login", { body: { email: "tenant@demo.test", password: "password123" } });
ok("an account without the Landlord role can't start a plan (403)", (await call("POST", "/payments/initialize", { token: tenantOnly.json.accessToken, body: {} })).status === 403);
const badPlan = await call("POST", "/payments/initialize", { token: tTok, body: { plan: "platinum" } });
ok("an unknown plan is refused (400)", badPlan.status === 400);
const init = await call("POST", "/payments/initialize", { token: tTok, body: { amount: 1, currency: "USD", email: "evil@x.test" } });
ok("returns 201 with a Paystack checkout URL, access code and our reference", init.status === 201 && /^https:\/\/checkout\.paystack\.com\//.test(init.json?.authorizationUrl ?? "") && init.json?.accessCode && /^nh-[0-9a-f]{32}$/.test(init.json?.reference ?? ""), JSON.stringify({ s: init.status, ref: init.json?.reference }));
ok("the PUBLIC key is handed to the browser; the response has no secret", init.json?.publicKey === PUBLIC && !JSON.stringify(init.json).includes(SECRET));
const REF = init.json.reference;
const row = await prisma.payment.findUnique({ where: { reference: REF } });
ok("a pending record exists for that user at the SERVER's price (client-sent amount/currency/email ignored)", row?.status === "pending" && row.userId === tenant.id && row.amount === 500000 && row.currency === "NGN" && row.purpose === "monthly" && row.intent === "new" && row.method === "paystack", JSON.stringify(row && { s: row.status, a: row.amount, c: row.currency }));
const live = await (await fetch(`${process.env.PAYSTACK_API_URL ?? "https://api.paystack.co"}/transaction/verify/${REF}`, { headers: { authorization: `Bearer ${SECRET}` } })).json();
ok("Paystack itself knows the transaction, with OUR amount and the user's real email (checked via its API)", live.status === true && live.data.amount === 500000 && live.data.status === "abandoned" && live.data.customer.email === A.email, `${live.data?.status}/${live.data?.amount}`);
ok("starting a payment grants nothing: subscription still none", (await call("GET", "/payments/subscription", { token: tTok })).json?.status === "none");

console.log("\n=== 2. Webhook signature verification (the security boundary) ===");
const good = chargeSuccess(REF);
const raw = JSON.stringify(good);
const before = await snapshot();
const tests = [
  ["no signature header", () => webhook(raw)],
  ["empty signature", () => webhook(raw, { "x-paystack-signature": "" })],
  ["garbage signature", () => webhook(raw, { "x-paystack-signature": "deadbeef" })],
  ["non-hex signature of the right length", () => webhook(raw, { "x-paystack-signature": "z".repeat(128) })],
  ["signature made with the WRONG secret", () => webhook(raw, { "x-paystack-signature": sign(raw, "sk_test_notTheRealSecret") })],
  ["a valid signature for a DIFFERENT body", () => webhook(raw, { "x-paystack-signature": sign(JSON.stringify(chargeSuccess("other"))) })],
  ["right body, signature of the body with one byte changed", () => webhook(raw + " ", { "x-paystack-signature": sign(raw) })],
  ["a tampered amount under the original signature", () => webhook(JSON.stringify({ ...good, data: { ...good.data, amount: 1 } }), { "x-paystack-signature": sign(raw) })],
  ["a SHA-256 signature instead of SHA-512", () => webhook(raw, { "x-paystack-signature": crypto.createHmac("sha256", SECRET).update(raw).digest("hex") })],
  ["a truncated (prefix) signature", () => webhook(raw, { "x-paystack-signature": sign(raw).slice(0, 64) })],
  ["an empty body", () => webhook("", { "x-paystack-signature": sign("") + "0" })],
];
for (const [name, send] of tests) { const r = await send(); ok(`refused (401): ${name}`, r.status === 401, `got ${r.status}`); }
ok("not one of those refused requests changed anything", (await snapshot()) === before && (await prisma.payment.findUnique({ where: { reference: REF } })).status === "pending");
const upper = await webhook(raw, { "x-paystack-signature": sign(raw).toUpperCase() });
ok("hex case does not matter for a genuine signature", upper.status === 200 && upper.json?.outcome === "confirmed");
// the payment is now confirmed by that call; reset it so the next section starts from a fresh one
const R2 = (await call("POST", "/payments/initialize", { token: lTok, body: {} })).json.reference;

console.log("\n=== 3. charge.success confirms the payment and activates the subscription ===");
const ev = chargeSuccess(R2);
const t0 = Date.now();
const first = await signed(ev);
const p2 = await prisma.payment.findUnique({ where: { reference: R2 } });
const sub = await prisma.subscription.findUnique({ where: { userId: landlord.id } });
ok("a correctly signed charge.success returns 200 and confirms", first.status === 200 && first.json?.outcome === "confirmed", JSON.stringify(first.json));
ok("the payment is confirmed with its paid time and Paystack's transaction id", p2.status === "confirmed" && p2.paidAt && p2.externalRef === String(ev.data.id));
ok("the user's subscription is active for the plan's 30 days, tied to that payment", sub?.status === "active" && sub.lastPaymentId === p2.id && Math.abs(sub.currentPeriodEnd.getTime() - (t0 + 30 * DAY)) < 60000, sub && sub.currentPeriodEnd.toISOString());
const st = (await call("GET", "/payments/subscription", { token: lTok })).json;
ok("GET /payments/subscription says active with an end date", st.status === "active" && st.currentPeriodEnd);
ok("…and still none for a user who never paid", (await call("GET", "/payments/subscription", { token: await login("admin@demo.test") })).json?.status === "none");

console.log("\n=== 4. Idempotency: Paystack retries ===");
const snap1 = await snapshot();
const again = await signed(ev);
ok("the same event again returns 200 (so Paystack stops retrying) and says already-confirmed", again.status === 200 && again.json?.outcome === "already-confirmed", JSON.stringify(again.json));
ok("nothing changed: same payment row, same subscription end", (await snapshot()) === snap1);
const burst = await Promise.all(Array.from({ length: 10 }, () => signed(ev)));
ok("10 simultaneous retries all return 200", burst.every((r) => r.status === 200));
ok("…and STILL nothing changed", (await snapshot()) === snap1);
// A race for a payment that is not confirmed yet: exactly one delivery may win.
const R3 = (await call("POST", "/payments/initialize", { token: C.token, body: {} })).json.reference;
const tRace = Date.now();
const ev3 = chargeSuccess(R3);
const race = await Promise.all(Array.from({ length: 12 }, () => signed(ev3)));
const wins = race.filter((r) => r.json?.outcome === "confirmed").length;
const subAfterRace = await prisma.subscription.findUnique({ where: { userId: C.user.id } });
ok("12 simultaneous FIRST deliveries: exactly one confirms, the rest see it already done", wins === 1 && race.every((r) => r.status === 200), `wins=${wins}`);
const periodLen = subAfterRace.currentPeriodEnd.getTime() - subAfterRace.currentPeriodStart.getTime();
ok("the subscription runs exactly ONE 30-day period, not twelve", periodLen === 30 * DAY && Math.abs(subAfterRace.currentPeriodStart.getTime() - tRace) < 60000, `${periodLen / DAY} days`);
ok("one payment row per reference; one subscription row per user", (await prisma.payment.count({ where: { reference: R3 } })) === 1 && (await prisma.subscription.count({ where: { userId: C.user.id } })) === 1);
ok("buying monthly AGAIN while it is active is refused (409 already_active), no pending row left behind", await (async () => { const n = await prisma.payment.count({ where: { userId: C.user.id } }); const r = await call("POST", "/payments/initialize", { token: C.token, body: {} }); return r.status === 409 && r.json?.code === "already_active" && (await prisma.payment.count({ where: { userId: C.user.id } })) === n; })());
ok("a different event type, validly signed, is acknowledged and ignored", (await signed({ event: "transfer.success", data: { reference: R3 } })).json?.handled === false);
const unknown = await signed(chargeSuccess("nh-not-one-of-ours"));
ok("a signed success for a reference we never issued is acknowledged and ignored", unknown.status === 200 && unknown.json?.outcome === "unknown-reference" && (await prisma.payment.count({ where: { reference: "nh-not-one-of-ours" } })) === 0);
ok("a signed event with a malformed body is a 400, not a crash", (await webhook("{not json", { "x-paystack-signature": sign("{not json") })).status === 400);

console.log("\n=== 5. Never accept the wrong money ===");
const mk = async (token) => (await call("POST", "/payments/initialize", { token, body: {} })).json.reference;
const Rm = await mk(D.token);
const wrongAmt = await signed(chargeSuccess(Rm, { amount: 100 }));
const pm = await prisma.payment.findUnique({ where: { reference: Rm } });
ok("a 'success' for a smaller amount is NOT confirmed (marked failed: amount_mismatch)", wrongAmt.json?.outcome === "mismatch" && pm.status === "failed" && pm.failureReason === "amount_mismatch");
ok("…and no subscription was created", (await prisma.subscription.count({ where: { userId: D.user.id } })) === 0);
const Rc = await mk(D.token);
const wrongCur = await signed(chargeSuccess(Rc, { currency: "USD" }));
ok("a 'success' in another currency is NOT confirmed either", wrongCur.json?.outcome === "mismatch" && (await prisma.payment.findUnique({ where: { reference: Rc } })).status === "failed");
const Rn = await mk(D.token);
const notSuccess = await signed({ event: "charge.success", data: { ...chargeSuccess(Rn).data, status: "abandoned" } });
ok("a charge.success whose data says it isn't successful changes nothing", notSuccess.json?.outcome === "pending" && (await prisma.payment.findUnique({ where: { reference: Rn } })).status === "pending");
const redo = await signed(chargeSuccess(Rm));
ok("a CORRECT success later for a mismatched reference can still confirm it (the real payment arrives)", redo.json?.outcome === "confirmed" && (await prisma.payment.findUnique({ where: { reference: Rm } })).status === "confirmed");
const noDowngrade = await signed(chargeSuccess(Rm, { amount: 1 }));
ok("…and once confirmed, a later bogus event can never un-confirm it", noDowngrade.json?.outcome === "already-confirmed" && (await prisma.payment.findUnique({ where: { reference: Rm } })).status === "confirmed");

console.log("\n=== 6. Expiry, renewal, and who can see what ===");
await prisma.subscription.update({ where: { userId: landlord.id }, data: { currentPeriodEnd: new Date(Date.now() - 2 * DAY) } });
ok("a subscription past its end reads as expired (no job needed)", (await call("GET", "/payments/subscription", { token: lTok })).json?.status === "expired");
const Rr = await mk(lTok); const tR = Date.now();
await signed(chargeSuccess(Rr));
const renewed = await prisma.subscription.findUnique({ where: { userId: landlord.id } });
ok("paying again after expiry starts a fresh 30 days from NOW (not from the old end)", Math.abs(renewed.currentPeriodEnd.getTime() - (tR + 30 * DAY)) < 60000 && (await call("GET", "/payments/subscription", { token: lTok })).json?.status === "active");
const mine = await call("GET", `/payments/${R2}`, { token: lTok });
ok("a user can read their own payment (status, amount, plan; no internals)", mine.status === 200 && mine.json.status === "confirmed" && mine.json.amount === 500000 && !("externalRef" in mine.json) && !("userId" in mine.json));
ok("someone else's reference looks like it doesn't exist (404)", (await call("GET", `/payments/${R2}`, { token: tTok })).status === 404);
ok("no token, no payment (401)", (await call("GET", `/payments/${R2}`)).status === 401);

console.log("\n=== 7. Confirmation without a webhook (the page after Paystack redirects back) ===");
const Rv = await mk(E.token);
const pend = await call("GET", `/payments/${Rv}`, { token: E.token });
ok("an unpaid transaction stays pending when Paystack is asked (it is 'abandoned' there)", pend.status === 200 && pend.json.status === "pending");

console.log("\n=== 8. Nothing sensitive leaks; payments are off without a key ===");
await new Promise((r) => setTimeout(r, 500));
const log = fs.readFileSync(API_LOG, "utf8");
ok("the secret key never appears in the API's log", !log.includes(SECRET));
ok("the public key never appears in the API's log", !log.includes(PUBLIC));
ok("no webhook payload (customer email, card digits) was logged", !log.includes("someone@example.com") && !log.includes("4081"));
// A second API with NO Paystack key: it must refuse to trust anything, even a signature made with the real key.
const NOKEY = 4002;
const child = spawn("node", ["src/server.js"], { cwd: API_DIR, env: { ...process.env, DATABASE_URL: DB_URL, PORT: String(NOKEY), NODE_ENV: "development", PAYSTACK_SECRET_KEY: "", PAYSTACK_PUBLIC_KEY: "" }, stdio: "ignore" });
await new Promise((r) => setTimeout(r, 4500));
try {
  const Rk = await mk(F.token);
  const nk = await webhook(JSON.stringify(chargeSuccess(Rk)), { "x-paystack-signature": sign(JSON.stringify(chargeSuccess(Rk))) }, `http://localhost:${NOKEY}`);
  ok("an API with no key refuses even a correctly signed webhook (503) and confirms nothing", nk.status === 503 && (await prisma.payment.findUnique({ where: { reference: Rk } })).status === "pending");
  const tok2 = (await call("POST", "/auth/login", { body: { email: F.email, password: "password123" }, base: `http://localhost:${NOKEY}` })).json.accessToken;
  ok("…and POST /payments/initialize answers 503", (await call("POST", "/payments/initialize", { token: tok2, body: {}, base: `http://localhost:${NOKEY}` })).status === 503);
} finally { child.kill(); }

console.log("\n=== 9. Deleting an account: the subscription goes, the payment records stay ===");
{
  const { spawnSync } = await import("node:child_process");
  const paymentsBefore = await prisma.payment.findMany({ where: { userId: landlord.id }, orderBy: { id: "asc" } });
  await prisma.user.update({ where: { id: landlord.id }, data: { deletionRequestedAt: new Date(), deletionScheduledFor: new Date(Date.now() + 30 * DAY) } });
  const penv = { ...process.env, DATABASE_URL: DB_URL, AWS_REGION: "us-east-1", AWS_S3_BUCKET: "nexthome-test", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_ENDPOINT_URL_S3: "http://127.0.0.1:4010" };
  const r = spawnSync("node", ["scripts/purge-deleted-accounts.js", "--execute", `--now=${new Date(Date.now() + 31 * DAY).toISOString()}`, "--user-id=" + landlord.id], { cwd: API_DIR, env: penv, encoding: "utf8", timeout: 120000 });
  const paymentsAfter = await prisma.payment.findMany({ where: { userId: landlord.id }, orderBy: { id: "asc" } });
  ok("the purge ran", r.status === 0, r.stderr.slice(0, 200));
  ok("the account's subscription row is deleted", (await prisma.subscription.count({ where: { userId: landlord.id } })) === 0);
  ok("every payment record is KEPT, unchanged (financial records)", paymentsAfter.length === paymentsBefore.length && paymentsAfter.length >= 2 && JSON.stringify(paymentsAfter) === JSON.stringify(paymentsBefore));
  ok("…and still points at the (now anonymised) account", (await prisma.user.findUnique({ where: { id: landlord.id } })).anonymizedAt !== null);
}

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail ? 1 : 0);
