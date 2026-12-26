// Purge: signup document folder sweep. LOCAL ONLY (nexthome_deltest, fake S3 :4010, API on :4001).
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
const API_DIR = (import.meta.dirname + "/..");
const require = createRequire(API_DIR + "/package.json");
const { PrismaClient } = require("@prisma/client");
const DB_URL = "postgresql://postgres:postgres@localhost:5432/nexthome_deltest";
const BASE = "http://localhost:4001", S3 = "http://127.0.0.1:4010";
const prisma = new PrismaClient({ datasourceUrl: DB_URL });

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const keys = async () => (await fetch(S3 + "/__keys")).json();
const ctl = (p) => fetch(S3 + p, { method: "POST" });
const seed = (k) => ctl(`/__seed?key=${encodeURIComponent(k)}`);
const folderOf = (phone) => `documents/pending-${crypto.createHash("sha256").update(phone).digest("hex")}/`;
const inFolder = async (f) => (await keys()).filter((k) => k.startsWith(f));
const purge = (args = []) => {
  const env = { ...process.env, DATABASE_URL: DB_URL, AWS_REGION: "us-east-1", AWS_S3_BUCKET: "nexthome-test", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_ENDPOINT_URL_S3: S3 };
  const now = new Date(Date.now() + 31 * 864e5).toISOString();
  const r = spawnSync("node", ["scripts/purge-deleted-accounts.js", "--json", `--now=${now}`, ...args], { cwd: API_DIR, env, encoding: "utf8", timeout: 120000 });
  const i = r.stdout.indexOf("\n{\n");
  return { code: r.status, out: r.stdout + r.stderr, json: i >= 0 ? JSON.parse(r.stdout.slice(i + 1)) : null };
};

console.log("\n=== Real signup: three uploads, only the last one submitted ===");
const P = "+2347000000555", OTHER = "+2347000000666";
const sent = await call("POST", "/auth/pre-register/send-otp", { body: { phone: P } });
const verified = await call("POST", "/auth/pre-register/verify-otp", { body: { phone: P, code: "123456" } });
const vt = verified.json?.phoneVerificationToken ?? verified.json?.token;
const uploaded = [];
for (const fileName of ["Jane_Doe_passport.pdf", "jane-second-try.pdf", "jane-final.pdf"]) {
  const r = await call("POST", "/auth/pre-register/presign-document", { body: { phoneVerificationToken: vt, fileName, fileType: "application/pdf", fileSize: 1000 } });
  const put = r.json?.uploadUrl && (await fetch(r.json.uploadUrl, { method: "PUT", body: "x", headers: { "content-type": "application/pdf" } }));
  if (put?.ok) uploaded.push(r.json.key);
}
ok("OTP and three uploads through the real routes", sent.status < 300 && Boolean(vt) && uploaded.length === 3, `send ${sent.status}, verify ${verified.status}, ${uploaded.length} uploaded`);
ok("they are in the folder the purge computes from the phone", (await inFolder(folderOf(P))).length === 3);
const reg = await call("POST", "/auth/register", { body: { name: "Jane Doe", email: "jane@t.test", phone: P, password: "password123", motherMaidenName: "M", dateOfBirth: "1990-05-17", roles: ["landlord"], phoneVerificationToken: vt, documentUrl: uploaded[2] } });
ok("register with the last one", reg.status === 201, `HTTP ${reg.status}`);
const jane = await prisma.user.findUnique({ where: { email: "jane@t.test" }, include: { roles: true } });

const admin = (await call("POST", "/auth/login", { body: { email: "admin@demo.test", password: "password123" } })).json.accessToken;
const rej = await call("PATCH", `/admin/users/${jane.id}/roles/landlord/reject`, { token: admin });
const role = await prisma.userRole.findUnique({ where: { userId_role: { userId: jane.id, role: "landlord" } } });
const noted = await prisma.auditLogEntry.findFirst({ where: { itemTitle: { startsWith: "Jane Doe — " } } });
ok("admin rejects it: now NO row points into the folder", rej.status === 200 && role.documentUrl === null);
ok("the audit note holds the key, with the file name and phone hash", noted.itemTitle.includes("jane-final") && noted.itemTitle.includes("pending-"));

await seed(`documents/${jane.id}/later-upload.pdf`);
await seed(folderOf(OTHER) + "someone-else.pdf");
// The number was used by another account earlier, whose role still names a file here.
const shared = folderOf(P) + "previous-owner.pdf";
await seed(shared);
await prisma.user.create({ data: { id: "prev-owner", email: "prev@t.test", name: "Previous Owner", phone: "+2347000000777", passwordHash: "x", roles: { create: [{ role: "landlord", state: "role_verified", documentUrl: shared }] } } });
// An account without a phone.
await prisma.user.create({ data: { id: "nophone", email: "np@t.test", name: "No Phone", passwordHash: "x", deletionRequestedAt: new Date(), deletionScheduledFor: new Date(Date.now() + 30 * 864e5) } });

const token = (await call("POST", "/auth/login", { body: { email: "jane@t.test", password: "password123" } })).json.accessToken;
ok("account requests deletion", (await call("POST", "/auth/delete-account", { token, body: { password: "password123" } })).status === 200);
const mine = [...uploaded, `documents/${jane.id}/later-upload.pdf`].sort();
const res = (r, id) => r.json.results.find((x) => x.userId === id);
const all = (await keys()).join();
const dbState = async () => JSON.stringify([await prisma.user.findMany({ orderBy: { id: "asc" } }), await prisma.userRole.findMany({ orderBy: { id: "asc" } }), await prisma.auditLogEntry.findMany({ orderBy: { id: "asc" } }), await prisma.preRegistrationOtp.findMany({ orderBy: { id: "asc" } })]);
const before = await dbState();

console.log("\n=== Dry run ===");
const dry = purge();
ok("lists both document folders", res(dry, jane.id).documentFoldersListed === 2);
ok("would delete all 4 of the account's files", JSON.stringify([...res(dry, jane.id).filesToDelete].sort()) === JSON.stringify(mine), `${res(dry, jane.id).filesToDelete.length} files`);
ok("would keep the file another account names", JSON.stringify(res(dry, jane.id).filesKeptBecauseShared) === JSON.stringify([shared]));
ok("no phone: only the user-id folder is listed", res(dry, "nophone").documentFoldersListed === 1 && res(dry, "nophone").filesToDelete.length === 0);
ok("dry run deleted nothing and wrote nothing", (await keys()).join() === all && (await dbState()) === before);

console.log("\n=== Failures leave everything for the next run ===");
await ctl(`/__failprefix?p=${encodeURIComponent("documents/pending-")}`);
const denied = purge(["--execute", `--user-id=${jane.id}`]);
ok("listing the signup folder refused: skipped, nothing deleted", denied.code === 1 && res(denied, jane.id).status === "skipped" && (await keys()).join() === all && (await dbState()) === before, res(denied, jane.id).reason);
await ctl("/__unfail");
await ctl(`/__fail?key=${encodeURIComponent(uploaded[0])}`);
const stuck = purge(["--execute", `--user-id=${jane.id}`]);
ok("one delete refused: skipped, database untouched", stuck.code === 1 && res(stuck, jane.id).status === "skipped" && (await dbState()) === before);
await ctl("/__unfail");

console.log("\n=== Execute (local) ===");
const done = purge(["--execute"]);
ok("both accounts purged", done.code === 0 && done.json.purged === 2, `${done.json?.purged}`);
ok("signup folder is empty apart from the other account's file", JSON.stringify(await inFolder(folderOf(P))) === JSON.stringify([shared]));
ok("user-id folder is empty", (await inFolder(`documents/${jane.id}/`)).length === 0);
ok("another number's folder is untouched", (await inFolder(folderOf(OTHER))).length === 1);
const entry = await prisma.auditLogEntry.findUnique({ where: { id: noted.id } });
ok("audit note keeps the event but not the file name or phone hash", entry.itemTitle === "Deleted user — Landlord (cleared document)" && entry.action === noted.action, entry.itemTitle);
ok("signup OTP rows for the number are gone", (await prisma.preRegistrationOtp.count({ where: { phone: P } })) === 0);

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail ? 1 : 0);
