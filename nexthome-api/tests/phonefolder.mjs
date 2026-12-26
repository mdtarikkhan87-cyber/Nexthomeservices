// Phone change also cleans the OLD number's signup upload folder. LOCAL ONLY (nexthome_deltest, fake S3 :4010, API :4001).
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
const API_DIR = (import.meta.dirname + "/..");
const require = createRequire(API_DIR + "/package.json");
const { PrismaClient } = require("@prisma/client");
const { preRegistrationFolder } = require(API_DIR + "/src/lib/document-key");
const { removeOldSignupDocuments } = require(API_DIR + "/src/lib/account-purge");
const DB_URL = "postgresql://postgres:postgres@localhost:5432/nexthome_deltest";
const BASE = "http://localhost:4001", S3 = "http://127.0.0.1:4010";
const API_LOG = (process.env.TEST_API_LOG ?? import.meta.dirname + "/.tmp/deltest-api.log");
const prisma = new PrismaClient({ datasourceUrl: DB_URL });

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };
const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const keys = async () => (await fetch(S3 + "/__keys")).json();
const under = async (folder) => (await keys()).filter((k) => k.startsWith(folder));
const put = async (url) => (await fetch(url, { method: "PUT", body: "x", headers: { "content-type": "application/pdf" } })).ok;
const purge = (args) => {
  const env = { ...process.env, DATABASE_URL: DB_URL, AWS_REGION: "us-east-1", AWS_S3_BUCKET: "nexthome-test", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_ENDPOINT_URL_S3: "http://127.0.0.1:4010" };
  const now = new Date(Date.now() + 31 * 864e5).toISOString();
  return spawnSync("node", ["scripts/purge-deleted-accounts.js", "--json", "--execute", `--now=${now}`, ...args], { cwd: API_DIR, env, encoding: "utf8", timeout: 120000 });
};

// OTP + token for a phone, then `n` presigned uploads into that phone's signup folder.
async function signup(phone, n) {
  await call("POST", "/auth/pre-register/send-otp", { body: { phone } });
  const v = await call("POST", "/auth/pre-register/verify-otp", { body: { phone, code: "123456" } });
  const token = v.json?.phoneVerificationToken;
  const uploaded = [];
  for (let i = 0; i < n; i++) {
    const r = await call("POST", "/auth/pre-register/presign-document", { body: { phoneVerificationToken: token, fileName: `f${i}.pdf`, fileType: "application/pdf", fileSize: 1000 } });
    if (r.json?.uploadUrl && (await put(r.json.uploadUrl))) uploaded.push(r.json.key);
  }
  return { phone, token, uploaded };
}
const register = async (email, proof, withDoc = true) => {
  const r = await call("POST", "/auth/register", { body: { name: email.split("@")[0], email, phone: proof.phone, password: "password123", motherMaidenName: "M", dateOfBirth: "1990-05-17", roles: ["landlord"], phoneVerificationToken: proof.token, ...(withDoc && { documentUrl: proof.uploaded[0] }) } });
  return { status: r.status, token: r.json?.accessToken, id: (await prisma.user.findUnique({ where: { email } }))?.id };
};
const otps = (phone) => prisma.preRegistrationOtp.count({ where: { phone } });

console.log("\n=== A. files in the old number's folder, then the number changes ===");
const A_OLD = "+2347200000001", A_NEW = "+2347200000002", STRANGER = "+2347200000090";
const oldA = await signup(A_OLD, 3);                      // [0] gets attached to the role; [1],[2] are abandoned uploads
const stranger = await signup(STRANGER, 2);              // someone else mid-signup
const a = await register("folder-a@t.test", oldA);
const newA = await signup(A_NEW, 2);                      // the NEW number's own pending folder (verified, unregistered)
const folderOld = preRegistrationFolder(A_OLD), folderNew = preRegistrationFolder(A_NEW), folderStranger = preRegistrationFolder(STRANGER);
ok("setup: registered; 3 files in the old folder, 2 in the new one, 2 in a stranger's", a.status === 201 && (await under(folderOld)).length === 3 && (await under(folderNew)).length === 2 && (await under(folderStranger)).length === 2);
const role = await prisma.userRole.findFirst({ where: { userId: a.id } });
ok("one old-folder file is attached to the account's role (under admin review)", role.documentUrl === oldA.uploaded[0]);
const moved = await call("PATCH", "/auth/me", { token: a.token, body: { phone: A_NEW } });
ok("the phone change succeeds", moved.status === 200 && moved.json?.phone === A_NEW);
const left = await under(folderOld);
ok("the two abandoned files in the old folder are gone", !left.includes(oldA.uploaded[1]) && !left.includes(oldA.uploaded[2]), JSON.stringify(left.length));
ok("the file the role still points at is KEPT (the document under review is not destroyed)", left.length === 1 && left[0] === oldA.uploaded[0]);
ok("the NEW number's folder is untouched (2 files)", (await under(folderNew)).length === 2);
ok("a stranger's signup folder is untouched (2 files)", (await under(folderStranger)).length === 2);
ok("the old number's OTP rows are cleared as well", (await otps(A_OLD)) === 0);
// The kept file still goes at purge time, by the key stored on the role.
await prisma.user.update({ where: { id: a.id }, data: { deletionRequestedAt: new Date(), deletionScheduledFor: new Date(Date.now() + 30 * 864e5) } });
const pr = purge(["--user-id=" + a.id]);
ok("at purge the kept file is deleted through the role's stored key: old folder now empty", pr.status === 0 && (await under(folderOld)).length === 0, `exit ${pr.status}`);

console.log("\n=== B. S3 refuses a delete: the phone change still succeeds ===");
const B_OLD = "+2347200000011", B_NEW = "+2347200000012";
const oldB = await signup(B_OLD, 3);
const b = await register("folder-b@t.test", oldB, false);   // no document attached: everything in the folder is abandoned
await fetch(`${S3}/__fail?key=${encodeURIComponent(oldB.uploaded[1])}`, { method: "POST" });
await prisma.preRegistrationOtp.create({ data: { phone: B_OLD, codeHash: "h", expiresAt: new Date() } });
const movedB = await call("PATCH", "/auth/me", { token: b.token, body: { phone: B_NEW } });
const leftB = await under(preRegistrationFolder(B_OLD));
ok("a refused delete does not fail the request", movedB.status === 200 && movedB.json?.phone === B_NEW);
ok("the other files were still removed; only the refused one is left", leftB.length === 1 && leftB[0] === oldB.uploaded[1], JSON.stringify(leftB.length));
ok("the OTP rows were cleared regardless (the more important part)", (await otps(B_OLD)) === 0);
await new Promise((r) => setTimeout(r, 500));
const log = fs.readFileSync(API_LOG, "utf8");
ok("the failure was logged, without the phone number or the key", /\[phone-change\] Couldn't delete a leftover signup file/.test(log) && !log.includes(B_OLD) && !log.includes(oldB.uploaded[1]));

console.log("\n=== C. nothing in the folder, and a failing/slow store ===");
const C_OLD = "+2347200000021", C_NEW = "+2347200000022";
const oldC = await signup(C_OLD, 0);
const c = await register("folder-c@t.test", oldC, false);
const movedC = await call("PATCH", "/auth/me", { token: c.token, body: { phone: C_NEW } });
ok("an empty old folder is fine", movedC.status === 200);
const noThrow = async (storage, timeoutMs) => { try { return await removeOldSignupDocuments("+2347200000031", { storage, timeoutMs }); } catch (e) { return "THREW " + e.message; } };
const r1 = await noThrow({ listKeys: async () => { throw Object.assign(new Error("denied"), { name: "AccessDenied" }); }, deleteKey: async () => {} });
ok("a refused LIST (missing s3:ListBucket) is swallowed and reported", typeof r1 === "object" && r1.failed === 1 && r1.deleted === 0, JSON.stringify(r1));
const r2 = await noThrow({ listKeys: () => new Promise(() => {}), deleteKey: async () => {} }, 200);
ok("a hung store is cut off by the timeout instead of blocking the request", typeof r2 === "object" && r2.failed === 1, JSON.stringify(r2));
const r3 = await removeOldSignupDocuments(null);
ok("an account with no old phone does nothing", r3.deleted === 0 && r3.failed === 0);
ok("name-only and same-phone updates leave the folder alone", await (async () => {
  const D = "+2347200000041"; const d = await signup(D, 2); const u = await register("folder-d@t.test", d, false);
  const n1 = await call("PATCH", "/auth/me", { token: u.token, body: { name: "Folder Dee" } });
  const n2 = await call("PATCH", "/auth/me", { token: u.token, body: { phone: D } });
  return n1.status === 200 && n2.status === 200 && (await under(preRegistrationFolder(D))).length === 2;
})());

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail ? 1 : 0);
