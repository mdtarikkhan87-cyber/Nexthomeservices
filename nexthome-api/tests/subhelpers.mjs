// Shared helpers for the subscription phase-1 suites. LOCAL ONLY (nexthome_deltest, API :4001).
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
export const API_DIR = (import.meta.dirname + "/..");
const require = createRequire(API_DIR + "/package.json");
const { PrismaClient } = require("@prisma/client");
const dotenv = require("dotenv");
export const DB_URL = "postgresql://postgres:postgres@localhost:5432/nexthome_deltest";
export const BASE = `http://localhost:${process.env.API_PORT ?? 4001}`;
export const prisma = new PrismaClient({ datasourceUrl: DB_URL });
const env = process.env;
export const SECRET = env.PAYSTACK_SECRET_KEY;
if (!SECRET) { console.error("PAYSTACK_SECRET_KEY missing from the environment (the runner sets it)"); process.exit(1); }
export const DAY = 864e5, HOUR = 36e5, MIN = 6e4;

let pass = 0, fail = 0;
export const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
export const done = async () => { console.log(`\n${pass} passed, ${fail} failed`); await prisma.$disconnect(); process.exit(fail ? 1 : 0); };
export const section = (t) => console.log(`\n=== ${t} ===`);

export const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
};
export const sign = (raw) => crypto.createHmac("sha512", SECRET).update(raw).digest("hex");
export const signed = async (event) => {
  const raw = JSON.stringify(event);
  const res = await fetch(BASE + "/webhooks/paystack", { method: "POST", headers: { "content-type": "application/json", "x-paystack-signature": sign(raw) }, body: raw });
  return { status: res.status, json: await res.json().catch(() => null) };
};
let txId = 900100;
export const chargeSuccess = (reference, amount, over = {}) => ({
  event: "charge.success",
  data: { id: ++txId, domain: "test", status: "success", reference, amount, currency: "NGN", paid_at: new Date().toISOString(), channel: "card", metadata: {}, customer: { email: "x@example.com" }, ...over },
});
export const refundEvent = (name, transactionReference, over = {}) => ({
  event: name,
  data: { id: 7770001, status: name.slice("refund.".length), transaction_reference: transactionReference, amount: 1, currency: "NGN", ...over },
});

let regN = 0;
const stamp = String(Date.now()).slice(-6);
/** A fresh landlord (registered, then marked verified so it may post listings). Re-logs in so the token reflects it. */
export const newLandlord = async (label) => {
  const email = `sub-${label}-${stamp}@example.com`;
  const r = await call("POST", "/auth/register", { body: { name: `Sub ${label}`, email, phone: `+2347${stamp}${String(++regN).padStart(2, "0")}0`, password: "password123", motherMaidenName: "M", dateOfBirth: "1990-05-17", roles: ["landlord"] } });
  if (r.status !== 201) throw new Error(`register ${label} failed ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const user = await prisma.user.findUnique({ where: { email } });
  await prisma.userRole.update({ where: { userId_role: { userId: user.id, role: "landlord" } }, data: { state: "role_verified" } });
  const login = await call("POST", "/auth/login", { body: { email, password: "password123" } });
  return { user, email, token: login.json.accessToken, id: user.id };
};
/** Gives the landlord plan access exactly as the admin "Activate subscription" button does (active, no end date).
 *  There is no free tier, so a test that needs a landlord to post listings, but isn't about billing, uses this. */
export const compLandlord = async (acct) => {
  await prisma.userRole.update({ where: { userId_role: { userId: acct.id, role: "landlord" } }, data: { subscriptionState: "active", subscriptionExpiresAt: null } });
  return acct;
};
export const login = async (email) => (await call("POST", "/auth/login", { body: { email, password: "password123" } })).json.accessToken;

/** initialize + confirm by signed webhook. Returns { init, ref, confirm }. */
export const pay = async (acct, plan, { amount } = {}) => {
  const init = await call("POST", "/payments/initialize", { token: acct.token, body: { plan } });
  if (init.status !== 201) return { init, ref: null, confirm: null };
  const confirm = await signed(chargeSuccess(init.json.reference, amount ?? init.json.amount));
  return { init, ref: init.json.reference, confirm };
};
export const subOf = (id) => prisma.subscription.findUnique({ where: { userId: id } });
export const roleOf = (id) => prisma.userRole.findUnique({ where: { userId_role: { userId: id, role: "landlord" } } });
/** Pretend the contract was confirmed `ms` earlier: shifts contract start, period start/end and the role's expiry back together. */
export const ageContract = async (id, ms) => {
  const s = await subOf(id);
  const back = (d) => new Date(d.getTime() - ms);
  await prisma.subscription.update({ where: { userId: id }, data: { contractStartedAt: back(s.contractStartedAt), currentPeriodStart: back(s.currentPeriodStart), currentPeriodEnd: back(s.currentPeriodEnd) } });
  const r = await roleOf(id);
  if (r.subscriptionExpiresAt) await prisma.userRole.update({ where: { id: r.id }, data: { subscriptionExpiresAt: back(r.subscriptionExpiresAt) } });
};
export const overview = async (acct) => (await call("GET", "/payments/subscription", { token: acct.token })).json;
export const listingBody = (n = 1) => ({ type: "rent", description: `A tidy two bedroom flat number ${n}, close to the market.`, price: 1200000, state: "Lagos", bedrooms: 2, photoUrl: "http://localhost:4010/nexthome-test/photo.jpg", galleryUrls: ["http://localhost:4010/nexthome-test/photo.jpg"] });
export const addListing = (acct, n = 1) => call("POST", "/listings", { token: acct.token, body: listingBody(n) });
export { require };
