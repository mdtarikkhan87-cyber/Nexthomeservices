// Verification Check (Terms 5.12.4). LOCAL ONLY: nexthome_deltest, fake S3 :4010, API :4001.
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

console.log("\n=== (a) phone verification is unchanged ===");
{
  const p = nextPhone();
  const s = await call("POST", "/auth/pre-register/send-otp", { body: { phone: p } });
  const bad = await call("POST", "/auth/pre-register/verify-otp", { body: { phone: p, code: "000000" } });
  const good = await call("POST", "/auth/pre-register/verify-otp", { body: { phone: p, code: "123456" } });
  ok("OTP send, a wrong code is refused, the right code returns a token", s.status === 200 && bad.status === 400 && Boolean(good.json?.phoneVerificationToken), `send ${s.status}, wrong ${bad.status}, right ${good.status}`);
}

console.log("\n=== (b) individual: date of birth ===");
const base = (extra = {}, phone) => ({ name: "Ada Okafor", email: `ada${Math.random().toString(36).slice(2, 8)}@t.test`, phone, password: "password123", motherMaidenName: "M", roles: ["tenant_buyer"], ...extra });
{
  const proof = await signupProof();
  const reg = (extra) => call("POST", "/auth/register", { body: base({ phoneVerificationToken: proof.token, documentUrl: proof.uploaded[0], ...extra }, proof.phone) });
  const none = await reg({});
  ok("no date of birth: 400", none.status === 400 && /date of birth/i.test(none.json?.message ?? ""), none.json?.message);
  const cases = [["not a date", "hello"], ["a day that doesn't exist", "2002-02-30"], ["in the future", dobYearsAgo(-1)], ["before 1900", "1850-01-01"], ["17 years old", dobYearsAgo(17)], ["a day short of 18", dobYearsAgo(18, 1)], ["wrong format", "17/05/1990"]];
  for (const [label, value] of cases) {
    const r = await reg({ dateOfBirth: value });
    ok(`refused: ${label}`, r.status === 400, `${value} -> ${r.status} ${r.json?.message ?? ""}`);
  }
  ok("none of those created an account", (await prisma.user.count({ where: { phone: proof.phone } })) === 0);
  const comp = await reg({ dateOfBirth: GOOD_DOB, companyName: "Acme Ltd" });
  ok("an individual may not send company details", comp.status === 400, comp.json?.message);
  const exact18 = await reg({ dateOfBirth: dobYearsAgo(18) });
  ok("exactly 18 today is accepted", exact18.status === 201, `HTTP ${exact18.status} ${exact18.json?.message ?? ""}`);
  const me = await call("GET", "/auth/me", { token: exact18.json?.accessToken });
  ok("stored, and /auth/me returns it as a plain date with account type individual", me.json?.dateOfBirth === dobYearsAgo(18) && me.json?.accountType === "individual" && me.json?.passwordHash === undefined && me.json?.motherMaidenName === undefined, `dateOfBirth=${me.json?.dateOfBirth}`);
}

console.log("\n=== (d) company registration ===");
const company = {};
{
  const proof = await signupProof(["rep-id.pdf", "cac.pdf", "address.pdf"]);
  const [idKey, cacKey, addrKey] = proof.uploaded;
  const reg = (extra) => call("POST", "/auth/register", { body: base({ accountType: "company", name: "Chidi Eze", roles: ["landlord"], phoneVerificationToken: proof.token, documentUrl: idKey, cacCertificateUrl: cacKey, proofOfAddressUrl: addrKey, ...extra }, proof.phone) });
  ok("a company without a name is refused", (await reg({ companyName: "" })).status === 400);
  ok("the same file for two slots is refused", (await reg({ companyName: "Eze Homes Ltd", proofOfAddressUrl: cacKey })).status === 400);
  const other = await signupProof(["foreign.pdf"]);
  const foreign = await reg({ companyName: "Eze Homes Ltd", cacCertificateUrl: other.uploaded[0] });
  ok("a file from another phone's signup folder is refused", foreign.status === 400, foreign.json?.message);
  const r = await reg({ companyName: "Eze Homes Ltd", dateOfBirth: GOOD_DOB, email: "company@t.test" });
  ok("a full company registration is accepted (no date of birth needed)", r.status === 201, `HTTP ${r.status} ${r.json?.message ?? ""}`);
  const u = await prisma.user.findUnique({ where: { email: "company@t.test" }, include: { roles: true, documents: true } });
  Object.assign(company, { id: u.id, idKey, cacKey, addrKey, phone: proof.phone });
  ok("saved as a company with its name, and no date of birth", u.accountType === "company" && u.companyName === "Eze Homes Ltd" && u.dateOfBirth === null);
  ok("both company papers stored, the ID is on the role, and the role awaits review", u.documents.length === 2 && u.documents.find((d) => d.kind === "cac_certificate")?.documentUrl === cacKey && u.documents.find((d) => d.kind === "proof_of_address")?.documentUrl === addrKey && u.roles[0].documentUrl === idKey && u.roles[0].state === "pending_admin_document_review");
}
{
  // Phone token expired / missing: nothing is attached, and nothing fails.
  const r = await call("POST", "/auth/register", { body: base({ accountType: "company", companyName: "No Proof Ltd", email: "noproof@t.test", roles: ["advertiser"], cacCertificateUrl: "documents/pending-x/a.pdf", proofOfAddressUrl: "documents/pending-x/b.pdf" }, nextPhone()) });
  const u = await prisma.user.findUnique({ where: { email: "noproof@t.test" }, include: { documents: true, roles: true } });
  ok("without a verified phone the papers are not attached (same rule as the ID)", r.status === 201 && u.documents.length === 0 && u.roles[0].state === "role_added");
}

console.log("\n=== admin review: date of birth and company papers beside the documents ===");
{
  const proof = await signupProof(["passport.pdf"]);
  const reg = await call("POST", "/auth/register", { body: base({ name: "Bola Ade", email: "bola@t.test", dateOfBirth: GOOD_DOB, roles: ["landlord"], phoneVerificationToken: proof.token, documentUrl: proof.uploaded[0] }, proof.phone) });
  const bola = await prisma.user.findUnique({ where: { email: "bola@t.test" } });
  const nonAdmin = await call("GET", `/admin/users/${bola.id}/roles/landlord/document`, { token: reg.json.accessToken });
  ok("a non-admin cannot open it", nonAdmin.status === 403);
  const d = await call("GET", `/admin/users/${bola.id}/roles/landlord/document`, { token: admin });
  ok("individual: the entered date of birth comes with the document", d.status === 200 && d.json.available === true && d.json.applicant?.dateOfBirth === GOOD_DOB && d.json.applicant?.accountType === "individual" && d.json.companyDocuments === undefined, JSON.stringify(d.json?.applicant));
  ok("the response never carries the stored key", !JSON.stringify(d.json).includes('"documentUrl"') && !JSON.stringify(d.json).includes('"key"'));

  const cd = await call("GET", `/admin/users/${company.id}/roles/landlord/document`, { token: admin });
  const docs = cd.json?.companyDocuments ?? [];
  ok("company: the ID plus the CAC certificate and proof of address, all viewable", cd.json?.available === true && docs.length === 2 && docs.every((x) => x.available && x.url) && docs[0].label === "CAC registration certificate" && docs[1].label === "Proof of address");
  ok("company: its name is shown for the admin to match against the certificate", cd.json?.applicant?.companyName === "Eze Homes Ltd" && cd.json?.applicant?.accountType === "company");
  const audit = await prisma.auditLogEntry.findMany({ where: { createdAt: { gt: sinceAudit } }, orderBy: { createdAt: "asc" } });
  const acts = audit.map((a) => a.action);
  ok("every file opened is logged: ID, certificate and proof of address, each by its own action", ["Viewed user document", "Viewed company certificate", "Viewed proof of address"].every((a) => acts.includes(a)), acts.join(", "));
  ok("the log names the person and role, never a key or a date of birth", audit.every((a) => !a.itemTitle.includes("documents/") && !a.itemTitle.includes(GOOD_DOB)));

  const list = await call("GET", "/admin/users", { token: admin });
  const row = list.json.find((u) => u.id === company.id);
  ok("the users list marks company accounts and does not carry dates of birth", row?.accountType === "company" && row?.companyName === "Eze Homes Ltd" && !JSON.stringify(list.json).includes(GOOD_DOB));

  // Verify: a company missing a paper cannot be verified.
  const saved = await prisma.userDocument.findMany({ where: { userId: company.id } });
  await prisma.userDocument.deleteMany({ where: { userId: company.id, kind: "proof_of_address" } });
  const blocked = await call("PATCH", `/admin/users/${company.id}/roles/landlord/verify`, { token: admin });
  ok("a company missing its proof of address cannot be verified", blocked.status === 409 && /Proof of address/.test(blocked.json?.message ?? ""), blocked.json?.message);
  await prisma.userDocument.create({ data: { userId: company.id, kind: "proof_of_address", documentUrl: saved.find((x) => x.kind === "proof_of_address").documentUrl } });
  const done = await call("PATCH", `/admin/users/${company.id}/roles/landlord/verify`, { token: admin });
  ok("with all three it verifies", done.status === 200 && done.json.state === "role_verified");
  const okIndividual = await call("PATCH", `/admin/users/${bola.id}/roles/landlord/verify`, { token: admin });
  ok("an individual verifies on the ID as before", okIndividual.status === 200);
}

console.log("\n=== resubmitting from the account page (authenticated) ===");
{
  // An account from before this check: no date of birth.
  const legacy = await prisma.user.findUnique({ where: { email: "tenant@demo.test" } });
  const tok = await login(legacy.email);
  const roleRow = await prisma.userRole.findFirst({ where: { userId: legacy.id } });
  const role = roleRow.role;
  const key = await upload(tok, "legacy-id.pdf");
  const noDob = await call("POST", `/trust/roles/${role}/document`, { token: tok, body: { documentUrl: key } });
  ok("an account without a date of birth must give one", noDob.status === 400 && /date of birth/i.test(noDob.json?.message ?? ""), noDob.json?.message);
  const bad = await call("POST", `/trust/roles/${role}/document`, { token: tok, body: { documentUrl: key, dateOfBirth: dobYearsAgo(10) } });
  ok("and it must be valid (18+)", bad.status === 400);
  const good = await call("POST", `/trust/roles/${role}/document`, { token: tok, body: { documentUrl: key, dateOfBirth: GOOD_DOB } });
  const afterGood = await prisma.user.findUnique({ where: { id: legacy.id } });
  ok("with a valid one it is stored and the role goes to review", good.status === 200 && good.json.state === "pending_admin_document_review" && afterGood.dateOfBirth?.toISOString().slice(0, 10) === GOOD_DOB, `HTTP ${good.status} ${JSON.stringify(good.json)} role=${role} email=${legacy.email}`);
  const fix = await call("POST", `/trust/roles/${role}/document`, { token: tok, body: { documentUrl: key, dateOfBirth: "1991-06-18" } });
  ok("a mistyped date can be corrected while nothing is verified", fix.status === 200 && (await prisma.user.findUnique({ where: { id: legacy.id } })).dateOfBirth.toISOString().slice(0, 10) === "1991-06-18");
  await call("PATCH", `/admin/users/${legacy.id}/roles/${role}/verify`, { token: admin });
  const locked = await call("POST", `/trust/roles/${role}/document`, { token: tok, body: { documentUrl: key, dateOfBirth: GOOD_DOB } });
  ok("once a role is verified the date is locked", locked.status === 409, locked.json?.message);
  const same = await call("POST", `/trust/roles/${role}/document`, { token: tok, body: { documentUrl: key, dateOfBirth: "1991-06-18" } });
  ok("sending the same date and file again changes nothing (stays verified)", same.status === 200 && same.json.state === "role_verified");
  const newFile = await upload(tok, "legacy-id-2.pdf");
  const replaced = await call("POST", `/trust/roles/${role}/document`, { token: tok, body: { documentUrl: newFile } });
  ok("replacing the ID of a verified role puts it back in review", replaced.status === 200 && replaced.json.state === "pending_admin_document_review");
}
{
  const ctok = await login("company@t.test");
  const idKey = await upload(ctok, "rep-id-new.pdf"), cac = await upload(ctok, "cac-new.pdf"), addr = await upload(ctok, "addr-new.pdf");
  const post = (body) => call("POST", "/trust/roles/landlord/document", { token: ctok, body });
  ok("a company must send both papers", (await post({ documentUrl: idKey })).status === 400 && (await post({ documentUrl: idKey, cacCertificateUrl: cac })).status === 400);
  ok("not another account's file", (await post({ documentUrl: idKey, cacCertificateUrl: cac, proofOfAddressUrl: "documents/someone-else/x.pdf" })).status === 400);
  ok("not one file for two slots", (await post({ documentUrl: idKey, cacCertificateUrl: cac, proofOfAddressUrl: cac })).status === 400);
  const r = await post({ documentUrl: idKey, cacCertificateUrl: cac, proofOfAddressUrl: addr });
  const rows = await prisma.userDocument.findMany({ where: { userId: company.id } });
  ok("a full resubmission replaces the papers on file; a verified company goes back to review", r.status === 200 && r.json.state === "pending_admin_document_review" && rows.length === 2 && rows.find((x) => x.kind === "cac_certificate").documentUrl === cac);
}

console.log("\n=== purge: nothing of this survives the account ===");
{
  const proof = await signupProof(["pid.pdf", "pcac.pdf", "paddr.pdf"]);
  const [i, c, a] = proof.uploaded;
  await call("POST", "/auth/register", { body: base({ accountType: "company", name: "Purge Rep", email: "purgeco@t.test", companyName: "Purge Co Ltd", roles: ["landlord"], phoneVerificationToken: proof.token, documentUrl: i, cacCertificateUrl: c, proofOfAddressUrl: a }, proof.phone) });
  const reg2 = await call("POST", "/auth/register", { body: base({ name: "Purge Person", email: "purgep@t.test", dateOfBirth: GOOD_DOB, roles: ["tenant_buyer"] }, nextPhone()) });
  const co = await prisma.user.findUnique({ where: { email: "purgeco@t.test" } });
  const pp = await prisma.user.findUnique({ where: { email: "purgep@t.test" } });
  await call("GET", `/admin/users/${co.id}/roles/landlord/document`, { token: admin });
  const t1 = await login("purgeco@t.test"), t2 = reg2.json.accessToken;
  await call("POST", "/auth/delete-account", { token: t1, body: { password: "password123" } });
  await call("POST", "/auth/delete-account", { token: t2, body: { password: "password123" } });
  const env = { ...process.env, DATABASE_URL: DB_URL, AWS_REGION: "us-east-1", AWS_S3_BUCKET: "nexthome-test", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_ENDPOINT_URL_S3: S3 };
  const run = (args) => { const r = spawnSync("node", ["scripts/purge-deleted-accounts.js", "--json", `--now=${new Date(Date.now() + 31 * 864e5).toISOString()}`, ...args], { cwd: API_DIR, env, encoding: "utf8", timeout: 120000 }); const k = r.stdout.indexOf("\n{\n"); return { code: r.status, json: k >= 0 ? JSON.parse(r.stdout.slice(k + 1)) : null, out: r.stdout + r.stderr }; };
  const before = JSON.stringify([await prisma.user.findMany({ orderBy: { id: "asc" } }), await prisma.userDocument.findMany({ orderBy: { id: "asc" } })]);
  const dry = run([`--user-id=${co.id}`]);
  const dr = dry.json?.results?.[0];
  ok("dry run: counts the two company papers and would delete all three files", dr?.counts?.companyDocuments === 2 && [i, c, a].every((k) => dr.filesToDelete.includes(k)), JSON.stringify(dr?.counts));
  ok("dry run changed nothing", JSON.stringify([await prisma.user.findMany({ orderBy: { id: "asc" } }), await prisma.userDocument.findMany({ orderBy: { id: "asc" } })]) === before);
  const ex = run(["--execute"]);
  const res = (id) => ex.json?.results?.find((x) => x.userId === id);
  ok("execute purges both accounts", ex.code === 0 && res(co.id)?.status === "purged" && res(pp.id)?.status === "purged", ex.out.slice(-300));
  const coAfter = await prisma.user.findUnique({ where: { id: co.id } }), ppAfter = await prisma.user.findUnique({ where: { id: pp.id } });
  ok("company name and date of birth are gone from both rows", coAfter.companyName === null && coAfter.dateOfBirth === null && ppAfter.dateOfBirth === null && ppAfter.companyName === null);
  ok("the company papers' rows and files are gone", (await prisma.userDocument.count({ where: { userId: co.id } })) === 0 && !(await keys()).some((k) => [i, c, a].includes(k)));
  const left = await prisma.auditLogEntry.count({ where: { itemTitle: { contains: "Purge Rep" } } });
  ok("audit entries (including the new view actions) no longer name the person", left === 0 && (await prisma.auditLogEntry.count({ where: { itemTitle: { startsWith: "Deleted user — " }, action: { in: ["Viewed company certificate", "Viewed proof of address"] } } })) >= 2, `entries still naming: ${left}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail ? 1 : 0);
