// Name lock after verification (PATCH /auth/me). LOCAL ONLY: nexthome_deltest, fake S3 :4010, API :4001.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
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
const put = async (url, type = "application/pdf") => (await fetch(url, { method: "PUT", body: "x", headers: { "content-type": type } })).ok;
const today = new Date();
const dobYearsAgo = (years, dayOffset = 0) => new Date(Date.UTC(today.getUTCFullYear() - years, today.getUTCMonth(), today.getUTCDate() + dayOffset)).toISOString().slice(0, 10);
const GOOD_DOB = "1990-05-17";

let phoneN = 100;
const nextPhone = () => `+23470009${String(++phoneN).padStart(5, "0")}`;
// OTP + token for a fresh phone, then presigned uploads under that phone's signup folder.
async function signupProof(fileNames = ["id.pdf"]) {
  const phone = nextPhone();
  await call("POST", "/auth/pre-register/send-otp", { body: { phone } });
  const v = await call("POST", "/auth/pre-register/verify-otp", { body: { phone, code: "123456" } });
  const token = v.json?.phoneVerificationToken;
  const uploaded = [];
  for (const fileName of fileNames) {
    const r = await call("POST", "/auth/pre-register/presign-document", { body: { phoneVerificationToken: token, fileName, fileType: "application/pdf", fileSize: 1000 } });
    if (r.json?.uploadUrl && (await put(r.json.uploadUrl))) uploaded.push(r.json.key);
  }
  return { phone, token, uploaded };
}
const login = async (email, password = "password123") => (await call("POST", "/auth/login", { body: { email, password } })).json?.accessToken;
const upload = async (token, fileName) => {
  const r = await call("POST", "/uploads/presign", { token, body: { purpose: "trust-document", fileName, fileType: "application/pdf", fileSize: 1000 } });
  await put(r.json.uploadUrl);
  return r.json.key;
};

const admin = await login("admin@demo.test");
const sinceAudit = (await prisma.auditLogEntry.findMany({ orderBy: { createdAt: "desc" }, take: 1 }))[0]?.createdAt ?? new Date(0);

const base = (extra = {}, phone) => ({ name: "Ada Okafor", email: `ada${Math.random().toString(36).slice(2, 8)}@t.test`, phone, password: "password123", motherMaidenName: "M", roles: ["tenant_buyer"], ...extra });
console.log("\n=== the name is locked once a role is verified (same point as the date of birth) ===");
{
  const patch = (tok, body) => call("PATCH", "/auth/me", { token: tok, body });
  const proof = await signupProof(["nameid.pdf"]);
  const reg = await call("POST", "/auth/register", { body: base({ name: "Nora Name", email: "nora@t.test", dateOfBirth: GOOD_DOB, roles: ["landlord"], phoneVerificationToken: proof.token, documentUrl: proof.uploaded[0] }, proof.phone) });
  const nora = await prisma.user.findUnique({ where: { email: "nora@t.test" } });
  const ntok = reg.json.accessToken;
  const pending = await patch(ntok, { name: "Nora Renamed" });
  ok("before verification the name can still be corrected (the admin compares at review)", pending.status === 200 && pending.json.name === "Nora Renamed");
  await call("PATCH", `/admin/users/${nora.id}/roles/landlord/verify`, { token: admin });
  const locked = await patch(ntok, { name: "Nora Other" });
  ok("after verification a different name is refused (409) with a clear message", locked.status === 409 && /already been checked/.test(locked.json?.message ?? ""), locked.json?.message);
  ok("and the stored name did not change", (await prisma.user.findUnique({ where: { id: nora.id } })).name === "Nora Renamed");
  const same = await patch(ntok, { name: "Nora Renamed" });
  ok("sending the same name is not a change (200)", same.status === 200);
  const both = await patch(ntok, { name: "Nora Third", phone: "+2347000099999" });
  ok("a name change cannot ride along with a phone change", both.status === 409 && (await prisma.user.findUnique({ where: { id: nora.id } })).phone !== "+2347000099999");
  const phoneOnly = await patch(ntok, { phone: "+2347000099998" });
  ok("the phone number can still be changed (it is re-verified separately)", phoneOnly.status === 200 && phoneOnly.json.phone === "+2347000099998");
  // Replacing the ID puts the role back in review: nothing verified, so the name is open again until re-approved.
  const key2 = await upload(ntok, "nora-new-id.pdf");
  await call("POST", "/trust/roles/landlord/document", { token: ntok, body: { documentUrl: key2 } });
  const reopened = await patch(ntok, { name: "Nora Fourth" });
  ok("if the ID is replaced the role is back in review, so the name is open again until an admin re-approves", reopened.status === 200);
  await call("PATCH", `/admin/users/${nora.id}/roles/landlord/verify`, { token: admin });
  ok("and locks again on re-approval", (await patch(ntok, { name: "Nora Fifth" })).status === 409);
  // One verified role is enough, even if the account holds a pending one too.
  const multi = await prisma.user.findUnique({ where: { email: "multi@demo.test" } });
  const mtok = await login("multi@demo.test");
  ok("an account with any verified role (seed: multi) cannot rename itself", (await patch(mtok, { name: "Musa Renamed" })).status === 409 && (await prisma.user.findUnique({ where: { id: multi.id } })).name === multi.name);
}


console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail ? 1 : 0);
