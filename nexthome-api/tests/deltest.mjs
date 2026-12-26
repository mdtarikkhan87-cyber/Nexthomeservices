// Account-deletion backend test. LOCAL ONLY: local Postgres (nexthome_deltest), fake S3 on :4010, API on :4001.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const API_DIR = (import.meta.dirname + "/..");
const require = createRequire(API_DIR + "/package.json");
const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcrypt");

const DB_URL = "postgresql://postgres:postgres@localhost:5432/nexthome_deltest";
if (!/localhost/.test(DB_URL)) throw new Error("test DB must be local");
const BASE = "http://localhost:4001";
const S3 = "http://127.0.0.1:4010";
const BUCKET_HOST = "https://nexthome-test.s3.us-east-1.amazonaws.com/";
const DAY = 864e5;
const prisma = new PrismaClient({ datasourceUrl: DB_URL });

let pass = 0, fail = 0;
function ok(name, cond, detail = "") {
  if (cond) pass++; else fail++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const section = (t) => console.log(`\n=== ${t} ===`);

async function call(method, path, { token, body, cookie, headers } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }), ...(cookie && { cookie }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* no body */ }
  const setCookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).find((c) => c.startsWith("nh_refresh=")) ?? null;
  return { status: res.status, json, cookie: setCookie };
}
async function login(email, password = "password123") {
  const r = await call("POST", "/auth/login", { body: { email, password } });
  return { ...r, token: r.json?.accessToken };
}
const s3keys = async () => (await (await fetch(S3 + "/__keys")).json());
const s3seed = (key) => fetch(`${S3}/__seed?key=${encodeURIComponent(key)}`, { method: "POST" });
const s3ctl = (p) => fetch(S3 + p, { method: "POST" });
const url = (key) => BUCKET_HOST + key;

const PURGE_ENV = {
  ...process.env, DATABASE_URL: DB_URL, NODE_ENV: "development",
  AWS_REGION: "us-east-1", AWS_S3_BUCKET: "nexthome-test", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test",
  AWS_ENDPOINT_URL_S3: S3,
};
function purge(args, env = PURGE_ENV) {
  const r = spawnSync("node", ["scripts/purge-deleted-accounts.js", "--json", ...args], { cwd: API_DIR, env, encoding: "utf8", timeout: 120000 });
  const out = (r.stdout || "") + (r.stderr || "");
  const i = (r.stdout || "").indexOf("\n{\n");
  let json = null;
  if (i >= 0) { try { json = JSON.parse(r.stdout.slice(i + 1)); } catch { /* ignore */ } }
  return { code: r.status, out, json };
}
const nowPlus = (days) => new Date(Date.now() + days * DAY).toISOString();

// ---------------------------------------------------------------------------
section("SETUP: users, content, files, conversations, ratings");
const hash = await bcrypt.hash("password123", 4);
async function mkUser(id, email, name, phone, roles) {
  await prisma.user.create({
    data: {
      id, email, name, phone, passwordHash: hash, motherMaidenName: "Maiden", emailVerifiedAt: new Date(), phoneVerifiedAt: new Date(),
      roles: { create: roles.map((r) => ({ role: r.role, state: "role_verified", subscriptionState: r.role === "landlord" ? "active" : null, documentUrl: r.doc ?? null, documentSubmittedAt: r.doc ? new Date() : null })) },
    },
  });
}
await mkUser("u-del", "dee.leter@t.test", "Dee Leter", "+2348011110001", [
  { role: "landlord", doc: "documents/u-del/id-card.pdf" },
  { role: "service_provider", doc: "documents/pending-abc123/legacy-doc.pdf" }, // pre-registration layout: not under documents/<userId>/
  { role: "advertiser" }, { role: "tenant_buyer" },
]);
await mkUser("u-other", "olu.other@t.test", "Olu Other", "+2348011110002", [{ role: "landlord" }, { role: "tenant_buyer" }]);
await mkUser("u-del2", "second.del@t.test", "Second Del", "+2348011110003", [{ role: "tenant_buyer" }]);
await mkUser("u-fail", "fail.user@t.test", "Fail User", "+2348011110004", [{ role: "landlord", doc: "documents/u-fail/f-id.pdf" }]);
await mkUser("u-rl", "rate.limit@t.test", "Rate Limit", "+2348011110005", [{ role: "tenant_buyer" }]);
await mkUser("u-cancel", "cancel.me@t.test", "Cancel Me", "+2348011110006", [{ role: "landlord" }]);

const listing = (id, landlordId, photoUrl, galleryUrls = []) => prisma.listing.create({
  data: { id, landlordId, type: "rent", title: `Listing ${id}`, description: "A test listing description.", price: 1000000, state: "Lagos", bedrooms: 2, photoUrl, galleryUrls, status: "live", verified: true },
});
await listing("l-del-1", "u-del", url("listings/u-del/aaa-front.jpg"), [url("listings/u-del/aaa-front.jpg"), url("listings/u-del/bbb-back.jpg")]);
// L2: a LEGACY un-prefixed key, an EXTERNAL image, and another account's object (shared).
await listing("l-del-2", "u-del", url("listings/legacy-uuid-old.jpg"), ["https://images.unsplash.com/photo-external", url("listings/u-other/other-photo.jpg")]);
await listing("l-other-1", "u-other", url("listings/u-other/other-photo.jpg"));
await listing("l-fail-1", "u-fail", url("listings/u-fail/f1.jpg"));
await listing("l-cancel-1", "u-cancel", url("listings/u-cancel/c.jpg"));
await prisma.serviceListing.create({ data: { id: "s-del-1", providerId: "u-del", category: "Boiler Repair", description: "Test boiler repair service.", state: "Lagos", photoUrl: url("listings/u-del/svc-photo.png"), status: "live", verified: true } });
await prisma.advertisement.create({ data: { id: "a-del-live", advertiserId: "u-del", imageUrl: url("ads/u-del/live-ad.png"), headline: "Del live ad", linkUrl: "https://example.com", status: "live", placement: "homepage-banner" } });
await prisma.advertisement.create({ data: { id: "a-del-pending", advertiserId: "u-del", imageUrl: "ads-pending/u-del/pending-ad.png", headline: "Del pending ad", linkUrl: "https://example.com", status: "pending_review" } });

const FILES_DEL = [
  "documents/u-del/id-card.pdf", "documents/u-del/replaced-1.pdf", "documents/u-del/replaced-2.pdf", "documents/u-del/replaced-3.pdf", // 4 under the prefix -> 2 list pages
  "documents/pending-abc123/legacy-doc.pdf", "listings/u-del/aaa-front.jpg", "listings/u-del/bbb-back.jpg", "listings/legacy-uuid-old.jpg",
  "listings/u-del/svc-photo.png", "ads/u-del/live-ad.png", "ads-pending/u-del/pending-ad.png",
];
const FILES_KEEP = ["listings/u-other/other-photo.jpg", "documents/u-other/other-id.pdf", "ads/u-other/x.png", "listings/u-cancel/c.jpg", "documents/u-fail/f-id.pdf", "listings/u-fail/f1.jpg", "documents/u-fail/orphan.pdf"];
await s3ctl("/__reset");
for (const k of [...FILES_DEL, ...FILES_KEEP]) await s3seed(k);

await prisma.savedListing.create({ data: { userId: "u-del", listingId: "l-other-1" } });
await prisma.savedListing.create({ data: { userId: "u-other", listingId: "l-del-1" } });
await prisma.conversation.create({ data: { id: "c1", participantAId: "u-del", participantBId: "u-other", listingId: "l-del-1" } });
await prisma.message.createMany({ data: [
  { conversationId: "c1", senderId: "u-other", body: "Hi, is it available?" },
  { conversationId: "c1", senderId: "u-del", body: "Yes it is." },
  { conversationId: "c1", senderId: "u-other", body: "Great, thanks." },
] });
await prisma.conversation.create({ data: { id: "c2", participantAId: "u-del", participantBId: "u-del2", serviceListingId: "s-del-1" } });
await prisma.message.create({ data: { conversationId: "c2", senderId: "u-del2", body: "Do you fix boilers?" } });
await prisma.rating.create({ data: { id: "r-written", raterId: "u-del", rateeId: "u-other", score: 5, comment: "Great landlord" } });
await prisma.rating.create({ data: { id: "r-received", raterId: "u-other", rateeId: "u-del", score: 4, comment: "Nice tenant" } });
await prisma.payment.create({ data: { userId: "u-del", method: "paystack", amount: 5000, currency: "NGN", status: "confirmed", purpose: "landlord_subscription" } });
await prisma.feedback.create({ data: { userId: "u-del", body: "Love the app" } });
await prisma.complaintTicket.create({ data: { id: "k1", userId: "u-del", subject: "A concern", body: "Details" } });
console.log("setup done; fake S3 holds", (await s3keys()).length, "objects");

const publicState = async () => {
  const [l, s, a] = await Promise.all([call("GET", "/listings?limit=50"), call("GET", "/services?limit=50"), call("GET", "/ads?limit=50")]);
  return { listings: l.json.listings.map((x) => x.id), services: s.json.services.map((x) => x.id), ads: a.json.ads.map((x) => x.id) };
};
const before = await publicState();
ok("BEFORE: del's unique category is offered in /services/categories", (await call("GET", "/services/categories")).json.categories.includes("Boiler Repair"));
ok("BEFORE: del's content is publicly visible", before.listings.includes("l-del-1") && before.services.includes("s-del-1") && before.ads.includes("a-del-live"), JSON.stringify({ l: before.listings.filter((x) => x.includes("del")), s: before.services, a: before.ads }));

const delLogin = await login("dee.leter@t.test");
const oldToken = delLogin.token;
const oldCookie = delLogin.cookie;
const other = await login("olu.other@t.test");

// ---------------------------------------------------------------------------
section("ITEM 5: rate limit on POST /auth/delete-account");
{
  const rl = await login("rate.limit@t.test");
  const results = [];
  for (let i = 0; i < 10; i++) {
    // a different (spoofed) client IP every time: an attacker rotating IPs
    const r = await call("POST", "/auth/delete-account", { token: rl.token, body: { password: "wrong-" + i }, headers: { "x-forwarded-for": `10.0.0.${i + 1}` } });
    results.push(r.status);
  }
  ok("10 wrong passwords (rotating IPs) are each refused with 403", results.every((s) => s === 403), results.join(","));
  const eleventh = await call("POST", "/auth/delete-account", { token: rl.token, body: { password: "password123" }, headers: { "x-forwarded-for": "10.0.0.99" } });
  ok("11th attempt is 429 even with the CORRECT password and a new IP", eleventh.status === 429, `${eleventh.status} ${JSON.stringify(eleventh.json)}`);
  const stillThere = await prisma.user.findUnique({ where: { id: "u-rl" }, select: { deletionRequestedAt: true } });
  ok("the rate-limited account was NOT scheduled for deletion", stillThere.deletionRequestedAt === null);
  const other429 = await call("POST", "/auth/delete-account", { token: other.token, body: { password: "wrong" } });
  ok("a different account is unaffected (own bucket): 403 not 429", other429.status === 403, String(other429.status));
  const noToken = await call("POST", "/auth/delete-account", { body: { password: "x" } });
  ok("no token: 401 before any password check", noToken.status === 401);
  // successful requests do not count: 9 wrong + 1 right works
  const cn = await login("cancel.me@t.test");
  for (let i = 0; i < 9; i++) await call("POST", "/auth/delete-account", { token: cn.token, body: { password: "bad" + i } });
  const good = await call("POST", "/auth/delete-account", { token: cn.token, body: { password: "password123" } });
  ok("9 failures then the correct password still succeeds (limit is 10 FAILED)", good.status === 200, String(good.status));
}

// ---------------------------------------------------------------------------
section("REQUEST DELETION: validation and refusal paths");
{
  const wrong = await call("POST", "/auth/delete-account", { token: oldToken, body: { password: "not-my-password" } });
  ok("wrong password -> 403 INVALID_PASSWORD (not 401, so no silent refresh+retry)", wrong.status === 403 && wrong.json.code === "INVALID_PASSWORD", JSON.stringify(wrong.json));
  const missing = await call("POST", "/auth/delete-account", { token: oldToken, body: {} });
  ok("missing password -> 400", missing.status === 400);
  const u = await prisma.user.findUnique({ where: { id: "u-del" } });
  const c = await prisma.listing.count({ where: { landlordId: "u-del", isPublished: true } });
  ok("a refused request changes nothing", u.deletionRequestedAt === null && c === 2);
  const admin = await login("admin@demo.test");
  const adminTry = await call("POST", "/auth/delete-account", { token: admin.token, body: { password: "password123" } });
  ok("admin account cannot be deleted through this flow (403)", adminTry.status === 403, adminTry.json?.message);
}

// ---------------------------------------------------------------------------
section("REQUEST DELETION: success -> content unpublished, signed out, public surfaces updated");
const t0 = Date.now();
const reqRes = await call("POST", "/auth/delete-account", { token: oldToken, body: { password: "password123" } });
ok("correct password -> 200 with scheduled date and graceDays", reqRes.status === 200 && reqRes.json.graceDays === 30, JSON.stringify(reqRes.json));
const days = (new Date(reqRes.json.deletionScheduledFor).getTime() - t0) / DAY;
ok("scheduled for ~30 days from now", days > 29.99 && days < 30.01, days.toFixed(4) + " days");
{
  const u = await prisma.user.findUnique({ where: { id: "u-del" } });
  ok("user row: deletionRequestedAt + deletionScheduledFor set, not anonymised", !!u.deletionRequestedAt && !!u.deletionScheduledFor && u.anonymizedAt === null);
  const [L, S, A] = await Promise.all([
    prisma.listing.findMany({ where: { landlordId: "u-del" } }), prisma.serviceListing.findMany({ where: { providerId: "u-del" } }), prisma.advertisement.findMany({ where: { advertiserId: "u-del" } }),
  ]);
  ok("ALL owned listings/services/ads are now isPublished=false", L.every((x) => !x.isPublished) && S.every((x) => !x.isPublished) && A.every((x) => !x.isPublished), `${L.length} listings, ${S.length} service, ${A.length} ads`);
  ok("rows are KEPT in the database (nothing deleted yet)", L.length === 2 && S.length === 1 && A.length === 2);
  ok("status untouched (still live) - visibility is isPublished only", L.every((x) => x.status === "live") && S[0].status === "live");
  const tokens = await prisma.refreshToken.count({ where: { userId: "u-del", revokedAt: null } });
  ok("all refresh tokens revoked (signed out everywhere)", tokens === 0, `${tokens} active`);
}
{
  const r = await call("POST", "/auth/refresh", { cookie: oldCookie });
  ok("the old session cookie can no longer refresh (401)", r.status === 401, String(r.status));
  const after = await publicState();
  ok("public /listings no longer shows del's listings", !after.listings.some((x) => x.startsWith("l-del")));
  ok("public /services no longer shows del's service", !after.services.includes("s-del-1"));
  ok("public /ads no longer shows del's ads", !after.ads.includes("a-del-live"));
  ok("other accounts' content is still public", after.listings.includes("l-other-1") && after.listings.includes("l-fail-1"));
  const cats = await call("GET", "/services/categories");
  ok("/services/categories no longer offers del's category (Boiler Repair), others unchanged", !cats.json.categories.includes("Boiler Repair") && cats.json.categories.includes("Plumber"), JSON.stringify(cats.json));
  ok("GET /listings/l-del-1 anonymous -> 404", (await call("GET", "/listings/l-del-1")).status === 404);
  ok("GET /services/s-del-1 anonymous -> 404", (await call("GET", "/services/s-del-1")).status === 404);
  ok("GET /ads/a-del-live anonymous -> 404", (await call("GET", "/ads/a-del-live")).status === 404);
  const saved = await call("GET", "/saved", { token: other.token });
  ok("another user's Saved list no longer shows del's listing", !JSON.stringify(saved.json).includes("l-del-1"));
  const startConv = await call("POST", "/conversations", { token: other.token, body: { serviceListingId: "s-del-1" } });
  ok("nobody can start a conversation about the hidden service (404)", startConv.status === 404);
}

// ---------------------------------------------------------------------------
section("BLOCKED: every route except me / cancel / refresh / logout while pending (spot checks across areas)");
const MSG = /^Your account is scheduled for deletion on \d{1,2} \w+ \d{4}\. Log in to cancel\.$/;
{
  const probes = [
    ["GET", "/conversations"], ["GET", "/saved"], ["GET", "/listings"], ["GET", "/listings/mine"], ["POST", "/listings", {}],
    ["POST", "/services", {}], ["PATCH", "/services/s-del-1", { isPublished: true }], ["PATCH", "/ads/a-del-live", { isPublished: true }],
    ["PATCH", "/listings/l-del-1", { isPublished: true }], ["POST", "/uploads/presign", {}], ["POST", "/auth/roles", { role: "landlord" }],
    ["PATCH", "/auth/me", { name: "Zed Zed" }], ["POST", "/ratings", {}], ["GET", "/admin/users"], ["POST", "/auth/delete-account", { password: "password123" }],
    ["GET", "/ads/mine"], ["GET", "/services/mine"], ["POST", "/conversations", { listingId: "l-other-1" }],
  ];
  let allBlocked = true, detail = [];
  for (const [m, p, b] of probes) {
    const r = await call(m, p, { token: oldToken, body: b });
    const good = r.status === 403 && r.json?.code === "ACCOUNT_PENDING_DELETION" && MSG.test(r.json?.message) && !!r.json?.deletionScheduledFor;
    if (!good) { allBlocked = false; detail.push(`${m} ${p} -> ${r.status}`); }
  }
  ok(`all ${probes.length} probed routes -> 403 ACCOUNT_PENDING_DELETION with the exact message + date`, allBlocked, detail.join("; "));
  const sample = await call("GET", "/conversations", { token: oldToken });
  console.log("      message:", sample.json.message);
  ok("the OLD 15-minute access token is blocked too (state read from DB, not the token)", sample.status === 403);
  ok("GET /auth/me still allowed", (await call("GET", "/auth/me", { token: oldToken })).status === 200);
  ok("POST /auth/logout still allowed", (await call("POST", "/auth/logout", { token: oldToken })).status === 204);
  ok("anonymous browsing is unaffected (no token)", (await call("GET", "/listings")).status === 200);
}

// ---------------------------------------------------------------------------
section("LOGIN WHILE PENDING: restricted session + the cancel prompt data");
let pend;
{
  pend = await login("dee.leter@t.test");
  ok("login succeeds (so the owner can cancel)", pend.status === 200 && !!pend.token);
  const me = await call("GET", "/auth/me", { token: pend.token });
  ok("/auth/me carries deletionRequestedAt + deletionScheduledFor (drives the cancel screen)", !!me.json.deletionScheduledFor && !!me.json.deletionRequestedAt && me.json.passwordHash === undefined, me.json.deletionScheduledFor);
  const blocked = await call("GET", "/conversations", { token: pend.token });
  ok("the new session is restricted too (403 + message)", blocked.status === 403 && MSG.test(blocked.json.message), blocked.json.message);
}

// ---------------------------------------------------------------------------
section("CANCEL: account restored, content stays unpublished until republished by hand");
{
  const bad = await call("POST", "/auth/cancel-deletion", {});
  ok("cancel needs a session (401)", bad.status === 401);
  const c = await call("POST", "/auth/cancel-deletion", { token: pend.token });
  ok("cancel -> 200", c.status === 200 && c.json.deletionScheduledFor === null && c.json.deletionRequestedAt === null, JSON.stringify({ s: c.status, f: c.json?.deletionScheduledFor }));
  const [L, S, A] = await Promise.all([
    prisma.listing.findMany({ where: { landlordId: "u-del" } }), prisma.serviceListing.findMany({ where: { providerId: "u-del" } }), prisma.advertisement.findMany({ where: { advertiserId: "u-del" } }),
  ]);
  ok("content is NOT auto-republished (all still isPublished=false)", L.every((x) => !x.isPublished) && S.every((x) => !x.isPublished) && A.every((x) => !x.isPublished));
  const pub = await publicState();
  ok("still absent from public surfaces after cancelling", !pub.listings.some((x) => x.startsWith("l-del")) && !pub.services.includes("s-del-1") && !pub.ads.includes("a-del-live"));
  ok("normal routes work again (GET /conversations 200)", (await call("GET", "/conversations", { token: pend.token })).status === 200);
  ok("cancelling again -> 409 (not pending)", (await call("POST", "/auth/cancel-deletion", { token: pend.token })).status === 409);
  // republish by hand
  ok("PATCH isPublished must be a boolean (400)", (await call("PATCH", "/services/s-del-1", { token: pend.token, body: { isPublished: "yes" } })).status === 400);
  const r1 = await call("PATCH", "/listings/l-del-1", { token: pend.token, body: { isPublished: true } });
  const r2 = await call("PATCH", "/services/s-del-1", { token: pend.token, body: { isPublished: true } });
  const r3 = await call("PATCH", "/ads/a-del-live", { token: pend.token, body: { isPublished: true } });
  ok("owner republishes listing/service/ad one by one (200)", r1.status === 200 && r2.status === 200 && r3.status === 200, `${r1.status}/${r2.status}/${r3.status}`);
  ok("republishing a live service/ad does NOT send it back to review", r2.json.status === "live" && r3.json.status === "live" && r2.json.verified === true);
  const pub2 = await publicState();
  ok("exactly the republished items are public again; the rest stay hidden", pub2.listings.includes("l-del-1") && !pub2.listings.includes("l-del-2") && pub2.services.includes("s-del-1") && pub2.ads.includes("a-del-live") && !pub2.ads.includes("a-del-pending"), JSON.stringify({ l: pub2.listings.filter((x) => x.includes("del")), a: pub2.ads }));
}
{
  // cancel after the grace period is over
  const cn = await login("cancel.me@t.test");
  await prisma.user.update({ where: { id: "u-cancel" }, data: { deletionScheduledFor: new Date(Date.now() - 1000) } });
  const late = await call("POST", "/auth/cancel-deletion", { token: cn.token });
  ok("cancel AFTER the grace period has ended -> 409 (no restore)", late.status === 409 && /no longer be restored/.test(late.json.message), late.json?.message);
  await prisma.user.update({ where: { id: "u-cancel" }, data: { deletionScheduledFor: new Date(Date.now() + 30 * DAY) } });
}

// ---------------------------------------------------------------------------
section("REQUEST AGAIN, then PURGE (all against LOCAL db + FAKE S3)");
{
  const again = await call("POST", "/auth/delete-account", { token: pend.token, body: { password: "password123" } });
  ok("owner can request deletion a second time", again.status === 200);
  // u-fail and u-del2 also ask, through the API
  for (const [email] of [["fail.user@t.test"], ["second.del@t.test"]]) {
    const l = await login(email); const r = await call("POST", "/auth/delete-account", { token: l.token, body: { password: "password123" } });
    ok(`${email} requests deletion`, r.status === 200);
  }
  // an admin row forced into a "due" state must never be selected
  await prisma.user.update({ where: { email: "admin@demo.test" }, data: { deletionRequestedAt: new Date(Date.now() - 40 * DAY), deletionScheduledFor: new Date(Date.now() - 10 * DAY) } });
}
const snapshot = async () => ({
  keys: await s3keys(),
  users: await prisma.user.count(), listings: await prisma.listing.count(), services: await prisma.serviceListing.count(), ads: await prisma.advertisement.count(),
  messages: await prisma.message.count(), ratings: await prisma.rating.count(), payments: await prisma.payment.count(),
});
{
  const s0 = await snapshot();
  const d1 = purge([]);
  ok("DRY RUN as of now: nothing is due yet (grace not over)", d1.code === 0 && d1.json.due === 0 && /DRY RUN/.test(d1.out), `due=${d1.json?.due}`);
  const d2 = purge([`--now=${nowPlus(10)}`]);
  ok("--now=+10 days: still nothing due", d2.json.due === 0);
  const e1 = purge(["--execute"]);
  ok("--execute as of now: nothing purged (cannot purge early)", e1.code === 0 && e1.json.purged === 0 && e1.json.due === 0);
  const s1 = await snapshot();
  ok("database and S3 unchanged by all of the above", JSON.stringify(s0) === JSON.stringify(s1));

  const d3 = purge([`--now=${nowPlus(31)}`]);
  ok("DRY RUN with --now=+31 days: lists the due accounts, still changes nothing", d3.code === 0 && d3.json.dryRun === true && d3.json.wouldPurge === 4, `due=${d3.json?.due} wouldPurge=${d3.json?.wouldPurge}`);
  const adminId = (await prisma.user.findUnique({ where: { email: "admin@demo.test" } })).id;
  ok("admin account (forced into a due state) is never selected", !d3.json.results.some((r) => r.userId === adminId) && d3.json.due === 4, `due=${d3.json.due}: ${d3.json.results.map((r) => r.userId).join(",")}`);
  const delPlan = d3.json.results.find((r) => r.userId === "u-del");
  console.log("      u-del plan: delete", delPlan.filesToDelete.length, "files; kept (shared):", JSON.stringify(delPlan.filesKeptBecauseShared), "; external images left alone:", delPlan.externalImagesLeftAlone);
  const expectDelete = new Set(FILES_DEL);
  ok("ITEM 2: plan names exactly the stored keys + the documents/ sweep (11 files)", delPlan.filesToDelete.length === 11 && FILES_DEL.every((k) => delPlan.filesToDelete.includes(k)), delPlan.filesToDelete.filter((k) => !expectDelete.has(k)).join(","));
  ok("ITEM 2: the un-prefixed legacy key is found from the DB row", delPlan.filesToDelete.includes("listings/legacy-uuid-old.jpg"));
  ok("ITEM 2: the documents/ sweep found the 3 replaced (unreferenced) docs across 2 list pages", ["replaced-1", "replaced-2", "replaced-3"].every((n) => delPlan.filesToDelete.includes(`documents/u-del/${n}.pdf`)));
  ok("ITEM 2: another account's object named by del's row is KEPT (listings/u-other/other-photo.jpg)", delPlan.filesKeptBecauseShared.includes("listings/u-other/other-photo.jpg") && !delPlan.filesToDelete.includes("listings/u-other/other-photo.jpg"));
  ok("ITEM 2: the external (Unsplash) image is not ours and is left alone", delPlan.externalImagesLeftAlone === 1);
  ok("dry run changed nothing", JSON.stringify(await snapshot()) === JSON.stringify(s1));
}

section("PURGE: S3 failure -> that account is skipped, database untouched, retried later");
{
  await s3ctl(`/__fail?key=${encodeURIComponent("listings/u-del/bbb-back.jpg")}`);
  const dbBefore = await snapshot();
  const r = purge(["--execute", `--now=${nowPlus(31)}`, "--user-id=u-del"]);
  const res = r.json.results[0];
  ok("one delete denied -> status skipped, exit code 1", res.status === "skipped" && r.code === 1, `${res.status} exit=${r.code}`);
  ok("failure names the exact key that could not be deleted", res.failures?.length === 1 && res.failures[0].key === "listings/u-del/bbb-back.jpg", JSON.stringify(res.failures));
  const u = await prisma.user.findUnique({ where: { id: "u-del" } });
  ok("ITEM 2: database untouched after the skip (not anonymised, rows intact)", u.anonymizedAt === null && u.email === "dee.leter@t.test" && (await prisma.listing.count({ where: { landlordId: "u-del" } })) === 2 && (await prisma.advertisement.count({ where: { advertiserId: "u-del" } })) === 2);
  const keysNow = await s3keys();
  ok("the other files WERE deleted (progress is kept); only the denied key remains for del", keysNow.includes("listings/u-del/bbb-back.jpg") && !keysNow.includes("listings/u-del/aaa-front.jpg"), `${keysNow.filter((k) => k.includes("u-del") || k.includes("legacy")).join(",")}`);
  ok("rows were not deleted from other tables either (messages/ratings intact)", (await prisma.message.count()) === dbBefore.messages && (await prisma.rating.count()) === dbBefore.ratings);
  await s3ctl("/__unfail");
}

section("PURGE: ListBucket denied -> that account skipped with a clear reason");
{
  await s3ctl(`/__failprefix?p=${encodeURIComponent("documents/u-fail/")}`);
  const r = purge(["--execute", `--now=${nowPlus(31)}`, "--user-id=u-fail"]);
  const res = r.json.results[0];
  ok("listing refused -> skipped, reason mentions the access error", res.status === "skipped" && /AccessDenied|Access Denied|could not list/i.test(res.reason), res.reason);
  ok("nothing was touched for that account", (await prisma.user.findUnique({ where: { id: "u-fail" } })).anonymizedAt === null && (await s3keys()).includes("listings/u-fail/f1.jpg"));
  await s3ctl("/__unfail");
}

section("PURGE: for real (grace expired), then idempotency");
const ratingsBefore = await prisma.rating.count();
const msgsBefore = await prisma.message.count({ where: { conversationId: "c1" } });
const paymentsBefore = await prisma.payment.count({ where: { userId: "u-del" } });
const rowBefore = await prisma.user.findUnique({ where: { id: "u-del" } });
const e = purge(["--execute", `--now=${nowPlus(31)}`, "--user-id=u-del"]);
const pr = e.json.results[0];
ok("purge u-del -> status purged, exit 0", pr.status === "purged" && e.code === 0, JSON.stringify(pr.deleted));
{
  // ITEM 3: exactly what was cleared
  const row = await prisma.user.findUnique({ where: { id: "u-del" } });
  console.log("\n      ITEM 3 - the user row, before -> after:");
  for (const f of ["name", "email", "phone", "passwordHash", "motherMaidenName", "emailVerifiedAt", "phoneVerifiedAt", "isAdmin", "deletionRequestedAt", "deletionScheduledFor", "anonymizedAt"]) {
    const show = (v) => (f === "passwordHash" ? (v ? `<${String(v).length}-char hash>` : "null") : v instanceof Date ? v.toISOString() : String(v));
    console.log(`        ${f.padEnd(21)} ${show(rowBefore[f]).padEnd(34)} -> ${show(row[f])}`);
  }
  ok("ITEM 3: name = 'Deleted user'", row.name === "Deleted user");
  ok("ITEM 3: real email is GONE (replaced by a non-identifying placeholder)", row.email === "deleted-u-del@deleted.invalid" && !JSON.stringify(row).includes("dee.leter"));
  ok("ITEM 3: phone is NULL", row.phone === null);
  ok("ITEM 3: password hash destroyed (random, not a bcrypt hash, differs from before)", row.passwordHash !== rowBefore.passwordHash && !/^\$2[aby]\$/.test(row.passwordHash) && row.passwordHash.startsWith("!"));
  ok("ITEM 3: mother's maiden name NULL, verification timestamps NULL, isAdmin false", row.motherMaidenName === null && row.emailVerifiedAt === null && row.phoneVerifiedAt === null && row.isAdmin === false);
  ok("anonymizedAt set; deletionScheduledFor cleared; deletionRequestedAt kept for the record", !!row.anonymizedAt && row.deletionScheduledFor === null && !!row.deletionRequestedAt);
  const lg = await login("dee.leter@t.test"); const lg2 = await login("deleted-u-del@deleted.invalid", "password123");
  ok("the old email can no longer log in (401), and the placeholder cannot either (401, not 500)", lg.status === 401 && lg2.status === 401, `${lg.status}/${lg2.status}`);
  ok("an old access token for the purged account is refused (401)", (await call("GET", "/auth/me", { token: oldToken })).status === 401);

  ok("content deleted: listings, services, ads, roles, saved rows, feedback all gone", (await prisma.listing.count({ where: { landlordId: "u-del" } })) === 0 && (await prisma.serviceListing.count({ where: { providerId: "u-del" } })) === 0 && (await prisma.advertisement.count({ where: { advertiserId: "u-del" } })) === 0 && (await prisma.userRole.count({ where: { userId: "u-del" } })) === 0 && (await prisma.savedListing.count({ where: { OR: [{ userId: "u-del" }, { listingId: { in: ["l-del-1", "l-del-2"] } }] } })) === 0 && (await prisma.feedback.count({ where: { userId: "u-del" } })) === 0);
  const keys = await s3keys();
  const leftover = FILES_DEL.filter((k) => keys.includes(k));
  ok("ITEM 2: every one of del's 11 S3 objects is gone", leftover.length === 0, leftover.join(","));
  ok("ITEM 2: other accounts' files all still present (incl. the shared one)", ["listings/u-other/other-photo.jpg", "documents/u-other/other-id.pdf", "ads/u-other/x.png", "listings/u-cancel/c.jpg", "documents/u-fail/f-id.pdf", "listings/u-fail/f1.jpg", "documents/u-fail/orphan.pdf"].every((k) => keys.includes(k)));
  const otherListing = await prisma.listing.findUnique({ where: { id: "l-other-1" } });
  ok("other's listing untouched and still public", !!otherListing && (await call("GET", "/listings/l-other-1")).status === 200);

  // conversations
  const c1 = await prisma.conversation.findUnique({ where: { id: "c1" } });
  ok("conversation with a live user is KEPT; its listing link is cleared", !!c1 && c1.listingId === null);
  ok("all 3 messages still there (incl. the deleted user's)", (await prisma.message.count({ where: { conversationId: "c1" } })) === msgsBefore && msgsBefore === 3);
  const inbox = await call("GET", "/conversations", { token: other.token });
  const conv = inbox.json.find((x) => x.id === "c1");
  const names = [conv.participantA.name, conv.participantB.name];
  ok("other user's inbox shows the deleted participant as 'Deleted user'", names.includes("Deleted user") && names.includes("Olu Other"), names.join(" / "));
  const hist = await call("GET", "/conversations/c1/messages", { token: other.token });
  ok("history readable by the other participant (3 messages)", hist.status === 200 && hist.json.length === 3);
  const send = await call("POST", "/conversations/c1/messages", { token: other.token, body: { body: "Hello?" } });
  ok("sending to the deleted account -> 409 with a clear message", send.status === 409 && /deleted their account/.test(send.json.message), send.json?.message);
  ok("conversation with ANOTHER pending user (c2) is kept for now", !!(await prisma.conversation.findUnique({ where: { id: "c2" } })));

  // ITEM 4: ratings
  ok("ITEM 4: ratings the user WROTE are kept (count unchanged)", (await prisma.rating.count({ where: { raterId: "u-del" } })) === 1);
  ok("ITEM 4: ratings RECEIVED about the user are kept (not deleted)", (await prisma.rating.count({ where: { rateeId: "u-del" } })) === 1);
  ok("ITEM 4: total rating count unchanged by the purge", (await prisma.rating.count()) === ratingsBefore, `${ratingsBefore} -> ${await prisma.rating.count()}`);
  const rr = await call("GET", "/ratings/user/u-other");
  ok("ITEM 4: other's public ratings still include the review, reviewer shown as 'Deleted user'", rr.json.length === 1 && rr.json[0].rater.name === "Deleted user" && rr.json[0].score === 5, JSON.stringify(rr.json.map((x) => x.rater.name)));
  const rate = await call("POST", "/ratings", { token: other.token, body: { rateeId: "u-del", score: 1 } });
  ok("nobody can rate the deleted account (404)", rate.status === 404);

  ok("payments kept, still linked to the anonymised user", (await prisma.payment.count({ where: { userId: "u-del" } })) === paymentsBefore && paymentsBefore === 1);
  const ticket = await prisma.complaintTicket.findUnique({ where: { id: "k1" } });
  ok("complaint ticket kept for the team but unlinked from the user", !!ticket && ticket.userId === null);

  const adminUsers = await call("GET", "/admin/users", { token: (await login("admin@demo.test")).token });
  ok("admin user list does not show the tombstone", !JSON.stringify(adminUsers.json).includes('"id":"u-del"') && !JSON.stringify(adminUsers.json).includes("Deleted user"));
  const reg = await call("POST", "/auth/register", { body: { name: "New Dee", email: "dee.leter@t.test", phone: "+2348011110001", password: "password123", motherMaidenName: "Z", dateOfBirth: "1990-05-17", roles: ["tenant_buyer"] } });
  ok("the same email AND phone can register a brand-new account again", reg.status === 201, String(reg.status));
}
{
  const again = purge(["--execute", `--now=${nowPlus(31)}`, "--user-id=u-del"]);
  ok("running the purge again is a no-op (idempotent): due 0", again.json.due === 0 && again.json.purged === 0 && again.code === 0);
}

section("PURGE: conversation between two deleted accounts is removed; ListBucket recovered");
{
  const a = purge(["--execute", `--now=${nowPlus(31)}`, "--user-id=u-del2"]);
  ok("purge u-del2 -> purged", a.json.results[0].status === "purged");
  ok("c2 (both participants now gone) is deleted along with its messages", !(await prisma.conversation.findUnique({ where: { id: "c2" } })) && (await prisma.message.count({ where: { conversationId: "c2" } })) === 0);
  ok("c1 (still has a live participant) survives", !!(await prisma.conversation.findUnique({ where: { id: "c1" } })));
  const f = purge(["--execute", `--now=${nowPlus(31)}`, "--user-id=u-fail"]);
  ok("u-fail purges once listing works again (retry succeeded)", f.json.results[0].status === "purged", f.json.results[0].status);
  const keys = await s3keys();
  ok("u-fail's files (incl. the orphan found by the documents/ sweep) are gone", !keys.some((k) => k.includes("u-fail")));
}

section("PURGE: safety rails on the command line");
{
  const REMOTE = { ...PURGE_ENV, DATABASE_URL: "postgresql://someuser:SuperSecretPw@db.example.invalid:5432/prod" };
  const x1 = purge(["--execute"], REMOTE);
  ok("--execute against a non-local database is refused (exit 1)", x1.code === 1 && /Refusing to --execute/.test(x1.out), x1.out.trim().split("\n").pop());
  const x2 = purge([`--now=${nowPlus(60)}`], REMOTE);
  ok("a DRY RUN with --now against a non-local database gets past the guard", /DRY RUN/.test(x2.out) && /\(simulated\)/.test(x2.out) && !/Refusing/.test(x2.out), x2.out.trim().split("\n")[0]);
  const x2b = purge(["--execute", `--now=${nowPlus(60)}`], REMOTE);
  ok("--execute with --now against a non-local database is refused", x2b.code === 1 && /Refusing --now with --execute/.test(x2b.out) && !/EXECUTE\n/.test(x2b.out), x2b.out.trim());
  const x3 = purge(["--execute", `--now=${nowPlus(60)}`, "--allow-remote-database"], REMOTE);
  ok("--execute with --now stays refused even WITH --allow-remote-database", x3.code === 1 && /Refusing --now with --execute/.test(x3.out));
  ok("the database password never appears in any output", ![x1, x2, x2b, x3].some((x) => x.out.includes("SuperSecretPw")));
  const x4 = purge(["--bogus"]);
  ok("unknown option is rejected", x4.code === 1 && /Unknown option/.test(x4.out));
}

section("REGRESSION: normal flows around the changed files");
{
  const t = await login("tenant@demo.test");
  ok("login still works for a normal account", t.status === 200 && !!t.token);
  ok("GET /listings, /services, /ads still 200 anonymously", (await call("GET", "/listings")).status === 200 && (await call("GET", "/services")).status === 200 && (await call("GET", "/ads")).status === 200);
  ok("seeded services/ads are visible (isPublished default true)", (await call("GET", "/services")).json.services.length >= 2 && (await call("GET", "/ads")).json.ads.length >= 1);
  ok("NUL byte still -> 400", (await call("POST", "/auth/login", { body: { email: "a\u0000b@x.com", password: "x" } })).status === 400);
  ok("a normal user's conversations/saved still 200", (await call("GET", "/conversations", { token: t.token })).status === 200 && (await call("GET", "/saved", { token: t.token })).status === 200);
}

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail ? 1 : 0);
