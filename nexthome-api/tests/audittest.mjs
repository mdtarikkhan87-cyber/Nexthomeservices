// Audit-log userId + purge by id + OTP cleanup on phone change. LOCAL ONLY (nexthome_deltest, fake S3 :4010, API :4001).
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
const API_DIR = (import.meta.dirname + "/..");
const require = createRequire(API_DIR + "/package.json");
const { PrismaClient } = require("@prisma/client");
const DB_URL = "postgresql://postgres:postgres@localhost:5432/nexthome_deltest";
const BASE = "http://localhost:4001";
const prisma = new PrismaClient({ datasourceUrl: DB_URL });

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const purge = (args = []) => {
  const env = { ...process.env, DATABASE_URL: DB_URL, AWS_REGION: "us-east-1", AWS_S3_BUCKET: "nexthome-test", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_ENDPOINT_URL_S3: "http://127.0.0.1:4010" };
  const now = new Date(Date.now() + 31 * 864e5).toISOString();
  const r = spawnSync("node", ["scripts/purge-deleted-accounts.js", "--json", `--now=${now}`, ...args], { cwd: API_DIR, env, encoding: "utf8", timeout: 120000 });
  const i = r.stdout.indexOf("\n{\n");
  return { code: r.status, out: r.stdout + r.stderr, json: i >= 0 ? JSON.parse(r.stdout.slice(i + 1)) : null };
};
const res = (run, id) => run.json?.results.find((r) => r.userId === id) ?? {};
const seedS3 = (key) => fetch(`http://127.0.0.1:4010/__seed?key=${encodeURIComponent(key)}`, { method: "POST" });
const requestDeletion = (id) => prisma.user.update({ where: { id }, data: { deletionRequestedAt: new Date(), deletionScheduledFor: new Date(Date.now() + 30 * 864e5) } });
const entries = (where) => prisma.auditLogEntry.findMany({ where, orderBy: { createdAt: "asc" } });
const snapshot = async () => JSON.stringify([await prisma.auditLogEntry.findMany({ orderBy: { id: "asc" } }), await prisma.preRegistrationOtp.findMany({ orderBy: { id: "asc" } }), await prisma.user.findMany({ orderBy: { id: "asc" } })]);

const admin = (await call("POST", "/auth/login", { body: { email: "admin@demo.test", password: "password123" } })).json.accessToken;
const adminId = (await prisma.user.findUnique({ where: { email: "admin@demo.test" } })).id;

// ---------------------------------------------------------------------------
console.log("\n=== A. A user who changed their name before being purged ===");
const OLD = "Before Rename", NEW = "After Rename", PHONE_A = "+2347100000001";
const regA = await call("POST", "/auth/register", { body: { name: OLD, email: "rename@t.test", phone: PHONE_A, password: "password123", motherMaidenName: "M", dateOfBirth: "1990-05-17", roles: ["landlord"] } });
const A = (await prisma.user.findUnique({ where: { email: "rename@t.test" } })).id;
const tokenA = (await call("POST", "/auth/login", { body: { email: "rename@t.test", password: "password123" } })).json.accessToken;
const setPending = async (key) => { await seedS3(key); await prisma.userRole.update({ where: { userId_role: { userId: A, role: "landlord" } }, data: { state: "pending_admin_document_review", documentUrl: key } }); };
const adm = async (method, path) => (await call(method, `/admin/users/${A}/roles/${path}`, { token: admin })).status;
await setPending(`documents/${A}/first.pdf`);
const s1 = await adm("GET", "landlord/document");            // entry under the OLD name
const s2 = await adm("PATCH", "landlord/reject");             // OLD name + cleared document key
const rn = await call("PATCH", "/auth/me", { token: tokenA, body: { name: NEW } });
await setPending(`documents/${A}/second.pdf`);
const s3 = await adm("PATCH", "landlord/verify");             // NEW name
const s4 = await adm("PATCH", "landlord/activate-subscription"); // NEW name
ok("register, 4 admin actions and the rename all succeed", regA.status === 201 && [s1, s2, s3, s4].every((s) => s === 200) && rn.status === 200, JSON.stringify([regA.status, s1, s2, rn.status, s3, s4]));
const aEntries = await entries({ userId: A });
ok("every new entry about the account was written WITH its userId (4)", aEntries.length === 4, `${aEntries.length}`);
ok("…and the titles show the old name on the first two, the new one on the last two", aEntries.filter((e) => e.itemTitle.startsWith(OLD)).length === 2 && aEntries.filter((e) => e.itemTitle.startsWith(NEW)).length === 2);
ok("without the id, the old-name entries would be unreachable by the current name", (await entries({ itemTitle: { startsWith: `${NEW} — ` } })).length === 2);

// A live namesake of the NEW name + same role: by name this would be "ambiguous", by id it must not matter.
await prisma.user.create({ data: { id: "namesake-live", email: "ns@t.test", name: NEW, passwordHash: "x", roles: { create: [{ role: "landlord", state: "role_added" }] } } });
await requestDeletion(A);
const before = await snapshot();
const dryA = purge();
ok("dry run changes nothing", (await snapshot()) === before);
ok("dry run: 4 entries by id, 0 by name, 0 ambiguous (the namesake doesn't matter)", res(dryA, A).auditLogEntriesAnonymizedById === 4 && res(dryA, A).auditLogEntriesAnonymizedByName === 0 && res(dryA, A).auditLogEntriesLeftAmbiguous === 0, JSON.stringify(res(dryA, A)));
const doneA = purge(["--execute"]);
const afterA = await entries({ userId: A });
ok("executed: all 4 entries now read Deleted user — Landlord (old name included)", afterA.length === 4 && afterA.every((e) => e.itemTitle.startsWith("Deleted user — Landlord")), JSON.stringify(afterA.map((e) => e.itemTitle)));
ok("the rejected one dropped its document key", afterA.some((e) => e.itemTitle === "Deleted user — Landlord (cleared document)") && !afterA.some((e) => e.itemTitle.includes("documents/")));
ok("neither the old nor the new name is left anywhere in the log", (await entries({ OR: [{ itemTitle: { contains: OLD } }, { itemTitle: { contains: NEW } }] })).length === 0);
ok("the report splits the counts: 4 by id / 0 by name / 0 ambiguous", res(doneA, A).auditLogEntriesAnonymizedById === 4 && res(doneA, A).auditLogEntriesAnonymizedByName === 0 && res(doneA, A).auditLogEntriesAnonymized === 4);
ok("the namesake's own data was not touched", (await prisma.user.findUnique({ where: { id: "namesake-live" } })).name === NEW);

// ---------------------------------------------------------------------------
console.log("\n=== B. A user who changed their phone before being purged ===");
const P_OLD = "+2347100000002", P_NEW = "+2347100000003", P_OTHER = "+2347100000099";
const otp = (phone) => prisma.preRegistrationOtp.create({ data: { phone, codeHash: "h", expiresAt: new Date() } });
const otps = (phone) => prisma.preRegistrationOtp.count({ where: { phone } });
const regB = await call("POST", "/auth/register", { body: { name: "Phone Mover", email: "mover@t.test", phone: P_OLD, password: "password123", motherMaidenName: "M", dateOfBirth: "1990-05-17", roles: ["landlord"] } });
const B = (await prisma.user.findUnique({ where: { email: "mover@t.test" } })).id;
const tokenB = (await call("POST", "/auth/login", { body: { email: "mover@t.test", password: "password123" } })).json.accessToken;
await otp(P_OLD); await otp(P_OLD); await otp(P_OTHER);
ok("setup: 2 signup rows for the old number, 1 for a stranger's", regB.status === 201 && (await otps(P_OLD)) === 2 && (await otps(P_OTHER)) === 1);
const same = await call("PATCH", "/auth/me", { token: tokenB, body: { phone: P_OLD } });
ok("sending the SAME phone changes nothing and keeps the rows", same.status === 200 && (await otps(P_OLD)) === 2);
const nameOnly = await call("PATCH", "/auth/me", { token: tokenB, body: { name: "Phone Mover Two" } });
ok("a name-only change leaves the phone rows alone", nameOnly.status === 200 && (await otps(P_OLD)) === 2);
const live = await prisma.user.findUnique({ where: { email: "landlord@demo.test" } });
const refused = await call("PATCH", "/auth/me", { token: tokenB, body: { phone: live.phone ?? "+2348000000000" } });
const stillThere = await otps(P_OLD);
ok("a refused change (number already taken) keeps the old rows", live.phone ? refused.status === 409 && stillThere === 2 : true, `${refused.status}/${stillThere}`);
await otp(P_OLD);
const moved = await call("PATCH", "/auth/me", { token: tokenB, body: { phone: P_NEW } });
ok("changing the phone succeeds and the response shows the new number", moved.status === 200 && moved.json?.phone === P_NEW);
ok("the OLD number's signup rows were cleared at that moment (none stranded)", (await otps(P_OLD)) === 0, `${await otps(P_OLD)} left`);
ok("a stranger's rows for another number are untouched", (await otps(P_OTHER)) === 1);
await otp(P_NEW);
await requestDeletion(B);
const dryB = purge(["--user-id=" + B]);
ok("purge dry run counts only the CURRENT number's row (1)", res(dryB, B).preRegistrationOtpRowsDeleted === 1, JSON.stringify(res(dryB, B)));
const doneB = purge(["--execute", "--user-id=" + B]);
ok("after the purge no row is left for either number", (await otps(P_OLD)) === 0 && (await otps(P_NEW)) === 0 && res(doneB, B).preRegistrationOtpRowsDeleted === 1);
ok("the stranger's row still exists", (await otps(P_OTHER)) === 1);

// ---------------------------------------------------------------------------
console.log("\n=== C. Legacy entries (userId null) ===");
const mk = (id, name, role = "landlord") => prisma.user.create({ data: { id, email: `${id}@t.test`, name, passwordHash: "x", deletionRequestedAt: new Date(), deletionScheduledFor: new Date(Date.now() + 30 * 864e5), roles: { create: [{ role, state: "role_added" }] } } });
const legacy = (id, action, itemTitle, userId = null) => prisma.auditLogEntry.create({ data: { id, actorId: adminId, action, itemTitle, userId } });
await mk("leg-main", "Legacy Person"); await mk("leg-twin-a", "Twin Name"); 
await prisma.user.create({ data: { id: "leg-twin-live", email: "tw@t.test", name: "Twin Name", passwordHash: "x", roles: { create: [{ role: "landlord", state: "role_added" }] } } });
await legacy("l-name", "Viewed user document", "Legacy Person — Landlord");                       // legacy, current name  -> by name
await legacy("l-name2", "Rejected user role", "Legacy Person — Landlord (cleared document: documents/pending-abc/x.pdf)");   // legacy cleared form -> by name
await legacy("l-oldname", "Viewed user document", "Someone Earlier — Landlord");                  // legacy, an OLD name nothing can match -> left alone
await legacy("l-twin", "Viewed user document", "Twin Name — Landlord");                            // legacy shared name -> ambiguous
await legacy("l-other-id", "Viewed user document", "Legacy Person — Landlord", "leg-twin-live");   // belongs to ANOTHER account by id -> fallback must skip it
await legacy("l-byid-weird", "Viewed user document", "unexpected shape", "leg-main");              // by id, odd title -> Deleted user
await legacy("l-byid-nonname", "Approved listing", "A flat title", "leg-main");                    // by id, but not a name-bearing action -> untouched
const dryC = purge(["--user-id=leg-main"]);
const rc = res(dryC, "leg-main");
ok("dry run: 1 by id (odd title), 2 by name (legacy), 0 ambiguous", rc.auditLogEntriesAnonymizedById === 1 && rc.auditLogEntriesAnonymizedByName === 2 && rc.auditLogEntriesLeftAmbiguous === 0, JSON.stringify(rc));
const doneC = purge(["--execute", "--user-id=leg-main"]);
const t = async (id) => (await prisma.auditLogEntry.findUnique({ where: { id } })).itemTitle;
ok("legacy current-name entries were anonymised by the name fallback", (await t("l-name")) === "Deleted user — Landlord" && (await t("l-name2")) === "Deleted user — Landlord (cleared document)");
ok("an unrecognised title linked by id becomes just 'Deleted user'", (await t("l-byid-weird")) === "Deleted user");
ok("a non-name action linked by id is left as it was", (await t("l-byid-nonname")) === "A flat title");
ok("an entry under an old name with no id is left alone, without a crash", (await t("l-oldname")) === "Someone Earlier — Landlord" && doneC.code === 0);
ok("the fallback skipped an entry that carries ANOTHER account's id", (await t("l-other-id")) === "Legacy Person — Landlord");
const doneT = purge(["--execute", "--user-id=leg-twin-a"]);
ok("a legacy entry with a shared name + role is left and reported ambiguous", (await t("l-twin")) === "Twin Name — Landlord" && res(doneT, "leg-twin-a").auditLogEntriesLeftAmbiguous === 1 && res(doneT, "leg-twin-a").auditLogEntriesAnonymizedByName === 0, JSON.stringify(res(doneT, "leg-twin-a")));
ok("the purge script prints the split", /by account id/.test(doneC.out) && /by name \(legacy, no id\)/.test(doneC.out));
const rerun = purge(["--execute", "--user-id=leg-main"]);
ok("running it again is harmless (account no longer due)", rerun.code === 0 && res(rerun, "leg-main").status !== "purged");

// ---------------------------------------------------------------------------
console.log("\n=== D. Every kind of admin entry carries the right userId ===");
const landlord = await prisma.user.findUnique({ where: { email: "landlord@demo.test" } });
const tenant = await prisma.user.findUnique({ where: { email: "tenant@demo.test" } });
const listing = await prisma.listing.findFirst({ where: { landlordId: landlord.id } });
const svc = await prisma.serviceListing.findFirst();
const ad = await prisma.advertisement.findFirst();
const ticket = await prisma.complaintTicket.create({ data: { userId: tenant.id, subject: "Audit test complaint", body: "b" } });
const anon = await prisma.complaintTicket.create({ data: { userId: null, subject: "Audit anon complaint", body: "b" } });
const conv = await prisma.conversation.create({ data: { participantAId: tenant.id, participantBId: landlord.id } });
const last = async (action) => (await prisma.auditLogEntry.findMany({ where: { action }, orderBy: { createdAt: "desc" }, take: 1 }))[0];
await call("PATCH", `/admin/listings/property/${listing.id}/approve`, { token: admin });
ok("approving a property listing records its landlord", (await last("Approved listing"))?.userId === landlord.id);
if (svc) { await call("PATCH", `/admin/listings/service/${svc.id}/approve`, { token: admin }); ok("approving a service listing records its provider", (await last("Approved listing"))?.userId === svc.providerId); }
if (ad) { await call("PATCH", `/admin/listings/advertisement/${ad.id}/reject`, { token: admin }); ok("rejecting an ad records its advertiser", (await last("Rejected listing"))?.userId === ad.advertiserId); }
await call("PATCH", `/admin/complaints/${ticket.id}/resolve`, { token: admin });
ok("resolving a complaint records the person who filed it", (await last("Resolved complaint"))?.userId === tenant.id);
await call("PATCH", `/admin/complaints/${anon.id}/resolve`, { token: admin });
ok("an anonymous complaint records no userId", (await last("Resolved complaint"))?.userId === null);
await call("GET", `/admin/conversations?userId=${tenant.id}`, { token: admin });
ok("listing a user's conversations records that user", (await last("Listed user conversations"))?.userId === tenant.id);
const ghost = await call("GET", "/admin/conversations?userId=not-a-real-account", { token: admin });
ok("an unknown account id still works and records null", ghost.status === 200 && (await last("Listed user conversations"))?.userId === null);
await call("GET", `/admin/conversations/${conv.id}/messages`, { token: admin });
ok("viewing a conversation (two people) records no userId", (await last("Viewed conversation messages"))?.userId === null);

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail ? 1 : 0);
