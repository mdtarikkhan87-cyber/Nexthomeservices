// Purge: signup OTP rows and audit-log names. LOCAL ONLY (nexthome_deltest, fake S3, API on :4001).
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
const pending = () => ({ deletionRequestedAt: new Date(), deletionScheduledFor: new Date(Date.now() + 30 * 864e5) });
const mk = (id, name, roles, { phone = null, del = true } = {}) =>
  prisma.user.create({ data: { id, email: `${id}@t.test`, name, phone, passwordHash: "x", ...(del && pending()), roles: { create: roles.map((role) => ({ role, state: "role_added" })) } } });
const actorId = (await prisma.user.findUnique({ where: { email: "admin@demo.test" } })).id;
const entry = (id, action, itemTitle) => prisma.auditLogEntry.create({ data: { id, actorId, action, itemTitle } });
const title = async (id) => (await prisma.auditLogEntry.findUnique({ where: { id } })).itemTitle;
const otp = (phone) => prisma.preRegistrationOtp.create({ data: { phone, codeHash: "h", expiresAt: new Date() } });
const otps = (phone) => prisma.preRegistrationOtp.count({ where: { phone } });
const snapshot = async () => JSON.stringify([
  await prisma.auditLogEntry.findMany({ orderBy: { id: "asc" } }),
  await prisma.preRegistrationOtp.findMany({ orderBy: { id: "asc" } }),
  await prisma.user.findMany({ orderBy: { id: "asc" } }),
]);

console.log("\n=== Entries written by the real admin routes ===");
const PHONE = "+2347000000001", OTHER = "+2347000000099";
const reg = await call("POST", "/auth/register", { body: { name: "Trace Person", email: "trace@t.test", phone: PHONE, password: "password123", motherMaidenName: "M", dateOfBirth: "1990-05-17", roles: ["service_user", "landlord"] } });
const uid = (await prisma.user.findUnique({ where: { email: "trace@t.test" } })).id;
for (const role of ["service_user", "landlord"]) {
  await prisma.userRole.update({ where: { userId_role: { userId: uid, role } }, data: { state: "pending_admin_document_review", documentUrl: `documents/${uid}/${role}.pdf` } });
}
for (const role of ["service_user", "landlord"]) await fetch(`http://127.0.0.1:4010/__seed?key=${encodeURIComponent(`documents/${uid}/${role}.pdf`)}`, { method: "POST" });
const admin = (await call("POST", "/auth/login", { body: { email: "admin@demo.test", password: "password123" } })).json.accessToken;
const adm = async (method, path) => (await call(method, `/admin/users/${uid}/roles/${path}`, { token: admin })).status;
const statuses = [
  await adm("GET", "service_user/document"), await adm("PATCH", "service_user/verify"), await adm("PATCH", "landlord/reject"),
  await adm("PATCH", "landlord/activate-subscription"), await adm("PATCH", "landlord/deactivate-subscription"),
];
const real = await prisma.auditLogEntry.findMany({ where: { itemTitle: { startsWith: "Trace Person — " } } });
ok("register + 5 admin actions succeed and log the name", reg.status === 201 && statuses.every((s) => s === 200) && real.length === 5, `${statuses.join(",")}; ${real.length} entries`);
ok("one of them is the '(cleared document: …)' form", real.some((e) => e.itemTitle.includes(" (cleared document: documents/")));

// Signup OTP rows and look-alikes that must NOT change.
await otp(PHONE); await otp(PHONE); await otp(OTHER);
await entry("d-title", "Approved listing", "Trace Person — Landlord");
await entry("d-longer", "Viewed user document", "Trace Person Jr — Landlord");
await entry("d-role", "Viewed user document", "Trace Person — Advertiser");

await mk("wild", "Pe%_ Test", ["service_user"]);
await entry("w-own", "Viewed user document", "Pe%_ Test — Service User");
await entry("w-decoy", "Viewed user document", "Perry Test — Service User");

await mk("twin-gone", "Same Name", ["service_user"]);
await mk("twin-live", "Same Name", ["service_user"], { del: false });
await entry("n-1", "Viewed user document", "Same Name — Service User");

await mk("role-gone", "Role Twin", ["landlord"]);
await mk("role-live", "Role Twin", ["tenant_buyer"], { del: false });
await entry("r-own", "Viewed user document", "Role Twin — Landlord");
await entry("r-other", "Viewed user document", "Role Twin — Renter / Buyer");

await mk("nophone", "No Phone", ["service_user"]);

const token = (await call("POST", "/auth/login", { body: { email: "trace@t.test", password: "password123" } })).json.accessToken;
ok("account requests deletion", (await call("POST", "/auth/delete-account", { token, body: { password: "password123" } })).status === 200);

console.log("\n=== Dry run ===");
const before = await snapshot();
const dry = purge();
const res = (r, id) => r.json.results.find((x) => x.userId === id);
ok("dry run exits 0 with 5 due accounts", dry.code === 0 && dry.json.wouldPurge === 5, `${dry.json?.wouldPurge}`);
ok("counts for the main account: 2 OTP rows, 5 audit entries", res(dry, uid).preRegistrationOtpRowsDeleted === 2 && res(dry, uid).auditLogEntriesAnonymized === 5, JSON.stringify([res(dry, uid).preRegistrationOtpRowsDeleted, res(dry, uid).auditLogEntriesAnonymized]));
ok("shared name + role is reported as ambiguous", res(dry, "twin-gone").auditLogEntriesLeftAmbiguous === 1 && res(dry, "twin-gone").auditLogEntriesAnonymized === 0);
ok("an account with no phone counts 0 OTP rows, not all of them", res(dry, "nophone").preRegistrationOtpRowsDeleted === 0);
ok("dry run changed nothing", before === (await snapshot()));

console.log("\n=== Same transaction: a failure in the anonymise step rolls both back ===");
await prisma.$executeRawUnsafe(`CREATE FUNCTION boom() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$ LANGUAGE plpgsql`);
await prisma.$executeRawUnsafe(`CREATE TRIGGER boom BEFORE UPDATE ON users FOR EACH ROW WHEN (NEW."anonymizedAt" IS NOT NULL) EXECUTE FUNCTION boom()`);
const broken = purge(["--execute"]);
ok("every account is skipped, exit 1", broken.code === 1 && broken.json.skipped === 5 && broken.json.purged === 0, `${broken.json?.skipped} skipped`);
ok("OTP rows, audit entries and users are all unchanged", before === (await snapshot()));
ok("a skipped account reports no deleted/renamed counts", res(broken, uid).preRegistrationOtpRowsDeleted === undefined);
await prisma.$executeRawUnsafe(`DROP TRIGGER boom ON users`);
await prisma.$executeRawUnsafe(`DROP FUNCTION boom`);

console.log("\n=== Execute (local) ===");
const done = purge(["--execute"]);
ok("all 5 purged", done.code === 0 && done.json.purged === 5, `${done.json?.purged}`);
ok("report: 2 OTP rows deleted, 5 entries renamed", res(done, uid).preRegistrationOtpRowsDeleted === 2 && res(done, uid).auditLogEntriesAnonymized === 5);
ok("that phone's OTP rows are gone", (await otps(PHONE)) === 0);
ok("another phone's OTP row is kept", (await otps(OTHER)) === 1);
const after = await prisma.auditLogEntry.findMany({ where: { id: { in: real.map((e) => e.id) } } });
ok("all 5 entries survive as 'Deleted user — <role>' with action, actor and time intact",
  after.length === 5 && after.every((e) => { const o = real.find((x) => x.id === e.id); return e.itemTitle === o.itemTitle.replace("Trace Person", "Deleted user").replace(/ \(cleared document: .*\)$/, " (cleared document)") && e.action === o.action && e.actorId === o.actorId && +e.createdAt === +o.createdAt; }),
  after.map((e) => e.itemTitle.slice(0, 40)).join(" | "));
ok("a listing title in the same form is untouched", (await title("d-title")) === "Trace Person — Landlord");
ok("a longer name is untouched", (await title("d-longer")) === "Trace Person Jr — Landlord");
ok("a role the account never held is untouched", (await title("d-role")) === "Trace Person — Advertiser");
ok("% and _ in a name are literal", (await title("w-own")) === "Deleted user — Service User" && (await title("w-decoy")) === "Perry Test — Service User");
ok("shared name + role: entry left as it was", (await title("n-1")) === "Same Name — Service User");
ok("shared name, different role: only the purged account's entry renamed", (await title("r-own")) === "Deleted user — Landlord" && (await title("r-other")) === "Role Twin — Renter / Buyer");
const leftovers = await prisma.auditLogEntry.count({ where: { itemTitle: { contains: "Trace Person" }, action: { not: "Approved listing" }, id: { notIn: ["d-longer", "d-role"] } } });
ok("nothing of the main account's name remains in its audit entries", leftovers === 0, `${leftovers}`);
const activity = (await call("GET", "/admin/activity", { token: admin })).json;
ok("the admin activity feed shows the placeholder", activity.some((e) => e.itemTitle === "Deleted user — Service User"));

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail ? 1 : 0);
