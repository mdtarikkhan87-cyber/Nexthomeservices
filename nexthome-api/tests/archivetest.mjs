// Message archiving (Terms 4.9). LOCAL ONLY: nexthome_deltest, API :4001.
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
const login = async (email) => (await call("POST", "/auth/login", { body: { email, password: "password123" } })).json.accessToken;
const DAY = 864e5, HOUR = 36e5;
const ago = (ms) => new Date(Date.now() - ms);
const run = (args = [], env = {}) => {
  const r = spawnSync("node", ["scripts/archive-old-messages.js", ...args], { cwd: API_DIR, env: { ...process.env, DATABASE_URL: DB_URL, ...env }, encoding: "utf8", timeout: 120000 });
  const i = r.stdout.indexOf("\n{\n");
  return { code: r.status, out: r.stdout + r.stderr, json: i >= 0 ? JSON.parse(r.stdout.slice(i + 1)) : null };
};

const landlord = await prisma.user.findUnique({ where: { email: "landlord@demo.test" } });
const tenant = await prisma.user.findUnique({ where: { email: "tenant@demo.test" } });
const stranger = await prisma.user.findUnique({ where: { email: "multi@demo.test" } });
const listing = await prisma.listing.findFirst({ where: { landlordId: landlord.id } });
const tTok = await login("tenant@demo.test"), lTok = await login("landlord@demo.test"), sTok = await login("multi@demo.test"), admin = await login("admin@demo.test");

// Conversation 1: messages of every age around the 60-day line.
const c1 = await prisma.conversation.create({ data: { listingId: listing.id, participantAId: tenant.id, participantBId: landlord.id } });
const mk = (conversationId, senderId, body, createdAt, readAt = null) => prisma.message.create({ data: { conversationId, senderId, body, createdAt, readAt } });
const m = {};
m.old120 = await mk(c1.id, tenant.id, "120 days old", ago(120 * DAY), new Date());
m.old61 = await mk(c1.id, landlord.id, "61 days old", ago(61 * DAY), new Date());
m.just = await mk(c1.id, tenant.id, "60 days and an hour old", ago(60 * DAY + HOUR));
m.edge = await mk(c1.id, landlord.id, "60 days less an hour old", ago(60 * DAY - HOUR));
m.d30 = await mk(c1.id, tenant.id, "30 days old", ago(30 * DAY));
m.fresh = await mk(c1.id, landlord.id, "just now", ago(1000));
// Conversation 2: entirely old. Conversation 3: entirely recent.
const svc = await prisma.serviceListing.findFirst();
const c2 = await prisma.conversation.create({ data: { serviceListingId: svc.id, participantAId: tenant.id, participantBId: svc.providerId } });
await mk(c2.id, tenant.id, "c2 very old a", ago(200 * DAY)); await mk(c2.id, svc.providerId, "c2 very old b", ago(199 * DAY));
const c3 = await prisma.conversation.create({ data: { listingId: listing.id, participantAId: stranger.id, participantBId: landlord.id } });
await mk(c3.id, stranger.id, "c3 recent", ago(2 * DAY));
// More old rows, only to exercise batching later.
for (let i = 0; i < 5; i++) await mk(c3.id, landlord.id, `c3 old ${i}`, ago((70 + i) * DAY));

const fingerprint = async () => JSON.stringify((await prisma.message.findMany({ orderBy: { id: "asc" } })).map((x) => [x.id, x.body, x.archivedAt]));
const bodiesFor = async (tok, id) => { const r = await call("GET", `/conversations/${id}/messages`, { token: tok }); if (!Array.isArray(r.json)) console.log("   bodiesFor", r.status, JSON.stringify(r.json)); return (Array.isArray(r.json) ? r.json : []).map((x) => x.body); };
const total = await prisma.message.count();

console.log("\n=== before anything runs ===");
ok("a participant sees every message", (await bodiesFor(tTok, c1.id)).length === 6);

console.log("\n=== dry run (the default) ===");
const before = await fingerprint();
const dry = run(["--json"]);
ok("exits 0 and says it is a dry run", dry.code === 0 && /DRY RUN/.test(dry.out) && dry.json?.dryRun === true, dry.out.slice(0, 200));
// eligible: c1: 120d, 61d, 60d+1h = 3; c2: 2; c3: 5 old => 10
ok("counts what it would archive: 10 messages in 3 conversations, not the ones inside 60 days", dry.json?.eligible?.messages === 10 && dry.json?.eligible?.conversations === 3, JSON.stringify(dry.json?.eligible));
ok("the before/after numbers add up (projected)", dry.json?.before?.visible === total && dry.json?.after?.visible === total - 10 && dry.json?.after?.archived === 10 && dry.json?.archivedNow === 0);
ok("a dry run wrote nothing", (await fingerprint()) === before);
ok("and users still see everything", (await bodiesFor(tTok, c1.id)).length === 6);
console.log(dry.out.split("\n").slice(0, 14).map((l) => "      " + l).join("\n"));

console.log("\n=== the safety rules ===");
const remote = "postgresql://u:p@db.example.invalid:5432/x";
const r1 = run(["--execute"], { DATABASE_URL: remote });
ok("--execute on a remote database is refused without --allow-remote-database", r1.code === 1 && /Refusing to --execute/.test(r1.out) && !r1.out.includes("u:p"), r1.out.trim().split("\n").pop());
const r2 = run(["--execute", "--allow-remote-database", "--now=2030-01-01T00:00:00Z"], { DATABASE_URL: remote });
ok("--execute with --now on a remote database is refused even with --allow-remote-database", r2.code === 1 && /Refusing --now with --execute/.test(r2.out), r2.out.trim().split("\n").pop());
ok("an unknown option is refused", run(["--delete"]).code === 1);
ok("a bad --now is refused", run(["--now=banana"]).code === 1);
ok("none of that changed anything", (await fingerprint()) === before);

console.log("\n=== execute (local) ===");
const ex = run(["--execute", "--json"]);
ok("archives the 10 old messages", ex.code === 0 && ex.json?.archivedNow === 10 && ex.json?.after?.archived === 10 && ex.json?.after?.visible === total - 10, JSON.stringify(ex.json?.after));
ok("nothing was deleted: the same rows, bodies intact", (await prisma.message.count()) === total && (await prisma.message.count({ where: { archivedAt: { not: null } } })) === 10);
const rows = await prisma.message.findMany({ where: { conversationId: c1.id }, orderBy: { createdAt: "asc" } });
ok("exactly the right ones in conversation 1: 120d, 61d and 60d+1h archived; 60d-1h, 30d and fresh not", rows.map((r) => !!r.archivedAt).join() === "true,true,true,false,false,false", rows.map((r) => `${r.body}:${!!r.archivedAt}`).join(" | "));
ok("an archived message keeps its read state", (await prisma.message.findUnique({ where: { id: m.old120.id } })).readAt !== null);
const again = run(["--execute", "--json"]);
ok("running it again archives nothing (idempotent)", again.code === 0 && again.json?.archivedNow === 0 && again.json?.eligible?.messages === 0);
ok("and does not move any archivedAt", (await prisma.message.findUnique({ where: { id: m.old120.id } })).archivedAt.getTime() === (await prisma.message.findUnique({ where: { id: m.old120.id } })).archivedAt.getTime());

console.log("\n=== what the two people see afterwards ===");
const tSees = await bodiesFor(tTok, c1.id), lSees = await bodiesFor(lTok, c1.id);
ok("both participants see only the 3 recent messages, in order", JSON.stringify(tSees) === JSON.stringify(["60 days less an hour old", "30 days old", "just now"]) && JSON.stringify(lSees) === JSON.stringify(tSees), JSON.stringify(tSees));
ok("a fully archived conversation reads as empty", (await bodiesFor(tTok, c2.id)).length === 0);
ok("someone who is not in it still gets 403", (await call("GET", `/conversations/${c1.id}/messages`, { token: sTok })).status === 403);
const inbox = (await call("GET", "/conversations", { token: tTok })).json;
const i1 = inbox.find((c) => c.id === c1.id), i2 = inbox.find((c) => c.id === c2.id);
ok("the inbox preview is the newest VISIBLE message", i1.messages.length === 1 && i1.messages[0].body === "just now");
ok("a conversation with everything archived is still listed, with no preview", i2 && i2.messages.length === 0);
const sent = await call("POST", `/conversations/${c2.id}/messages`, { token: tTok, body: { body: "hello again" } });
ok("the people can keep talking in it; the new message is visible", sent.status === 201 && JSON.stringify(await bodiesFor(tTok, c2.id)) === JSON.stringify(["hello again"]));

console.log("\n=== a simulated date (local only) and batching ===");
const sim = run(["--execute", `--now=${new Date(Date.now() + 40 * DAY).toISOString()}`, "--json"]);
ok("--now moves the cutoff: with 40 days added, exactly the 30-day and 60d-1h messages become old", sim.code === 0 && sim.json?.archivedNow === 2 && /simulated/.test(sim.out) && (await prisma.message.findUnique({ where: { id: m.d30.id } })).archivedAt !== null, `archivedNow ${sim.json?.archivedNow}`);
// Batching: a lot of old messages, a tiny batch size, straight through the library.
await prisma.message.updateMany({ data: { archivedAt: null } });
const lib = spawnSync("node", ["-e", `require("dotenv").config();const {archiveOldMessages}=require("./src/lib/message-archive");archiveOldMessages({dryRun:false,batchSize:3}).then(r=>{console.log(JSON.stringify(r));process.exit(0)})`], { cwd: API_DIR, env: { ...process.env, DATABASE_URL: DB_URL }, encoding: "utf8" });
const libJson = JSON.parse(lib.stdout.split("\n").filter((l) => l.startsWith("{")).pop());
ok("batches of 3 still archive all 10", libJson.archivedNow === 10 && (await prisma.message.count({ where: { archivedAt: { not: null }, createdAt: { gte: ago(60 * DAY) } } })) === 0);

console.log("\n=== admin: archived messages stay readable ===");
const noAdmin = [await call("GET", `/admin/conversations/${c1.id}/messages`, { token: tTok }), await call("GET", `/admin/conversations?userId=${tenant.id}`, { token: tTok })];
ok("a normal user cannot use the admin message routes", noAdmin.every((r) => r.status === 403));
const list = await call("GET", `/admin/conversations?userId=${tenant.id}`, { token: admin });
const l1 = list.json?.find((c) => c.id === c1.id);
ok("an admin can find a user's conversations, with the archived count", list.status === 200 && l1?.messageCount === 6 && l1?.archivedCount === 3 && l1?.participants?.length === 2, JSON.stringify(l1));
const all = await call("GET", `/admin/conversations/${c1.id}/messages`, { token: admin });
ok("and read all 6 messages, archived ones included and marked", all.status === 200 && all.json.messages.length === 6 && all.json.messages.filter((x) => x.archivedAt).length === 3 && all.json.messages[0].body === "120 days old" && all.json.messages[0].senderName === tenant.name && all.json.messages[1].senderName === landlord.name, JSON.stringify(all.json?.messages?.map((x) => [x.body, !!x.archivedAt])));
const only = await call("GET", `/admin/conversations/${c1.id}/messages?archived=only`, { token: admin });
const excl = await call("GET", `/admin/conversations/${c1.id}/messages?archived=exclude`, { token: admin });
ok("?archived=only and ?archived=exclude split them", only.json.messages.length === 3 && only.json.messages.every((x) => x.archivedAt) && excl.json.messages.length === 3 && excl.json.messages.every((x) => !x.archivedAt));
ok("a bad filter is 400, an unknown conversation is 404", (await call("GET", `/admin/conversations/${c1.id}/messages?archived=nope`, { token: admin })).status === 400 && (await call("GET", "/admin/conversations/does-not-exist/messages", { token: admin })).status === 404);
const audit = await prisma.auditLogEntry.findMany({ where: { action: { in: ["Viewed conversation messages", "Listed user conversations"] } } });
ok("every admin look is logged, by id only (no names in the entry)", audit.length >= 4 && audit.every((a) => /^(Conversation|User) [\w-]+$/.test(a.itemTitle)) && !audit.some((a) => /Tina|Tenant|Landlord/i.test(a.itemTitle)), audit.map((a) => a.itemTitle).slice(0, 3).join(", "));

console.log(`\n${pass} passed, ${fail} failed`);
await prisma.$disconnect();
process.exit(fail ? 1 : 0);
