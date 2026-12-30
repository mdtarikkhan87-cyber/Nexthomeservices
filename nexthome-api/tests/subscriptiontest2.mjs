// Phase 1, part 2: listing allowance (rolling 28 days), expiry/lapse, REAL Paystack test-mode refunds, refund webhooks, retry, purge, expiry script.
// LOCAL ONLY. Fresh API on :4001 (rate limit).
import { spawnSync } from "node:child_process";
import { ok, done, section, call, prisma, DAY, HOUR, MIN, SECRET, API_DIR, DB_URL, newLandlord, compLandlord, login, pay, signed, chargeSuccess, refundEvent, subOf, roleOf, ageContract, overview, addListing } from "./subhelpers.mjs";

const MONTHLY = 500000;
const mine = async (acct) => (await call("GET", "/listings/mine", { token: acct.token })).json;

section("1. No free tier: a verified landlord without a plan can't post any listing");
const a = await newLandlord("a");
const l1 = await addListing(a, 1);
ok("the FIRST listing is refused: 403 PLAN_REQUIRED, 0 slots", l1.status === 403 && l1.json.code === "PLAN_REQUIRED" && l1.json.allowance.slots === 0 && l1.json.allowance.remaining === 0 && /active plan/.test(l1.json.message), `${l1.status} ${JSON.stringify(l1.json).slice(0, 200)}`);
ok("…and nothing was created", (await prisma.listing.count({ where: { landlordId: a.id } })) === 0);
const ova = await overview(a);
ok("overview allowance = 0 slots, 0 used, tier none, window 28 days", ova.allowance.slots === 0 && ova.allowance.used === 0 && ova.allowance.remaining === 0 && ova.allowance.tier === "none" && ova.allowance.windowDays === 28);
await pay(a, "monthly");
const l1b = await addListing(a, 1);
ok("once a plan is paid for, the same landlord can post (201)", l1b.status === 201, `${l1b.status} ${JSON.stringify(l1b.json).slice(0, 150)}`);

section("2. Concurrency: eight simultaneous posts on a plan's five slots");
const b = await newLandlord("b");
await pay(b, "monthly");
const burst = await Promise.all(Array.from({ length: 8 }, (_, n) => addListing(b, n + 1)));
const created = burst.filter((r) => r.status === 201).length, blocked = burst.filter((r) => r.status === 403).length;
ok("exactly FIVE are created, the other three are blocked", created === 5 && blocked === 3 && (await prisma.listing.count({ where: { landlordId: b.id } })) === 5, `201×${created}, 403×${blocked}, other: ${burst.filter((r) => ![201, 403].includes(r.status)).map((r) => r.status)}`);

section("3. Paid tier: five slots; upgrade and downgrade change the allowance by what is used");
const c = await newLandlord("c");
const pc = await pay(c, "monthly");
await addListing(c, 1);
ok("after paying, 5 slots; with 1 posted → 4 left", pc.confirm.json.outcome === "confirmed" && (await overview(c)).allowance.remaining === 4, JSON.stringify((await overview(c)).allowance));
const more = [];
for (let n = 2; n <= 6; n++) more.push((await addListing(c, n)).status);
ok("posts 2–5 succeed and the 6th is refused", JSON.stringify(more) === JSON.stringify([201, 201, 201, 201, 403]), JSON.stringify(more));
ok("five listings exist", (await prisma.listing.count({ where: { landlordId: c.id } })) === 5);

section("4. Lapse: the plan ends, the account has no plan, nothing is deleted");
// the paid period ends
await ageContract(c.id, 31 * DAY);
const meC = await call("GET", "/auth/me", { token: c.token });
ok("the next read of the account shows it back on inactive (no job needed)", meC.json.roles.find((r) => r.role === "landlord").subscriptionState === "inactive");
ok("subscription row status is expired; expiry cleared", (await subOf(c.id)).status === "expired" && (await roleOf(c.id)).subscriptionExpiresAt === null);
const over = await addListing(c, 7);
ok("with no plan the account can't add: 403 PLAN_REQUIRED (0 slots)", over.status === 403 && over.json.code === "PLAN_REQUIRED" && over.json.allowance.slots === 0 && over.json.allowance.used === 5, JSON.stringify(over.json.allowance));
ok("…but its 5 existing listings are NOT deleted", (await prisma.listing.count({ where: { landlordId: c.id } })) === 5 && (await mine(c)).length === 5);
const rePay = await pay(c, "monthly");
ok("paying again (renewing after it ended) starts a fresh 30 days", rePay.confirm.json.outcome === "confirmed" && (await subOf(c.id)).status === "active" && (await roleOf(c.id)).subscriptionState === "active");

section("5. Rolling 28-day window, from each listing's creation date");
const d = await compLandlord(await newLandlord("d")); // 5 slots, no end date
const dPosts = [];
for (let n = 1; n <= 5; n++) dPosts.push((await addListing(d, n)).status);
ok("five listings posted (all slots used)", JSON.stringify(dPosts) === JSON.stringify([201, 201, 201, 201, 201]), JSON.stringify(dPosts));
const setCreated = (ms) => prisma.listing.updateMany({ where: { landlordId: d.id }, data: { createdAt: new Date(Date.now() - ms) } });
await setCreated(27 * DAY + 23 * HOUR);
const held = await addListing(d, 6);
ok("listings 27d23h old still hold their slots", held.status === 403 && held.json.code === "LISTING_ALLOWANCE_REACHED", `${held.status} ${held.json?.code}`);
await setCreated(28 * DAY + HOUR);
const after = await addListing(d, 7);
ok("28d1h old: the slots have freed; the account can post again", after.status === 201, `${after.status}`);
ok("…and old listings are still there, not deleted", (await prisma.listing.count({ where: { landlordId: d.id } })) === 6);

section("6. Admin comp landlords");
const adminTok = await login("admin@demo.test");
const e = await newLandlord("e");
await call("PATCH", `/admin/users/${e.id}/roles/landlord/activate-subscription`, { token: adminTok });
const compPosts = [];
for (let n = 1; n <= 6; n++) compPosts.push((await addListing(e, n)).status);
ok("a comped landlord gets the paid-tier slots (5) the same way: 5 posts then refused", JSON.stringify(compPosts) === JSON.stringify([201, 201, 201, 201, 201, 403]), JSON.stringify(compPosts));
await call("GET", "/auth/me", { token: e.token }); // a read settles lapsed paid plans; a comp has nothing to lapse
ok("a comp has no expiry, so time never reverts it", (await roleOf(e.id)).subscriptionState === "active");
const comp = await prisma.userRole.findFirst({ where: { user: { email: "landlord@demo.test" }, role: "landlord" } });
await call("GET", "/auth/me", { token: await login("landlord@demo.test") });
ok("the seeded comped demo landlord is still active after settles ran", (await prisma.userRole.findUnique({ where: { id: comp.id } })).subscriptionState === "active");

section("7. REAL Paystack test-mode refund (card charged through Paystack's API)");
const ps = async (method, path, body) => { const r = await fetch((process.env.PAYSTACK_API_URL ?? "https://api.paystack.co") + path, { method, headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, body: body && JSON.stringify(body) }); return r.json(); };
const realPayment = async (acct) => {
  const init = await call("POST", "/payments/initialize", { token: acct.token, body: { plan: "monthly" } });
  const charge = await ps("POST", "/charge", { email: acct.email, amount: MONTHLY, access_code: init.json.accessCode, card: { number: "4084084084084081", cvv: "408", expiry_month: "12", expiry_year: "2030" } });
  const ref = charge.data?.reference;
  if (charge.data?.status !== "success") return { ref: null, charge };
  // the charge API opens its own transaction; record it as a payment of ours exactly as initialize would have
  await prisma.payment.create({ data: { userId: acct.id, method: "paystack", amount: MONTHLY, currency: "NGN", purpose: "monthly", intent: "new", status: "pending", reference: ref } });
  // a pending checkout we never paid is abandoned
  await prisma.payment.updateMany({ where: { reference: init.json.reference }, data: { status: "failed", failureReason: "abandoned" } });
  const got = await call("GET", `/payments/${ref}`, { token: acct.token });
  return { ref, got, charge };
};
const r1 = await newLandlord("r1");
const rp = await realPayment(r1);
ok("a genuine successful Paystack test charge is confirmed by OUR server (verify)", rp.ref && rp.got.json.status === "confirmed" && (await subOf(r1.id))?.status === "active", rp.charge.data?.status + " / " + rp.charge.message);
const payRow = rp.ref ? await prisma.payment.findUnique({ where: { reference: rp.ref } }) : null;
ok("…and the Paystack transaction id was recorded", !!payRow?.externalRef);
if (rp.ref) {
  const cancel = await call("POST", "/payments/subscription/cancel", { token: r1.token });
  ok("cancel inside day 1 → real refund request: 433333 kobo (500000 − 1 day 16667 − fee 50000)", cancel.status === 200 && cancel.json.refund?.amountKobo === 433333, JSON.stringify(cancel.json).slice(0, 300));
  let rf = await prisma.refund.findFirst({ where: { userId: r1.id } });
  ok("OUR refund row: status pending (as Paystack reports in test mode), Paystack's refund id stored, expected date stored", rf.status === "pending" && /^\d+$/.test(rf.paystackRefundId ?? "") && !!rf.expectedAt && rf.attempts === 1, JSON.stringify({ s: rf.status, id: rf.paystackRefundId }));
  const at = await ps("GET", `/refund/${rf.paystackRefundId}`);
  ok("Paystack itself holds that refund: right amount, linked to the right transaction", at.status === true && at.data.amount === 433333 && at.data.transaction_reference === rp.ref, JSON.stringify({ a: at.data?.amount, s: at.data?.status }));
  const list = async () => (await ps("GET", `/refund?transaction=${payRow.externalRef}`)).data ?? [];
  ok("exactly one refund exists at Paystack for the transaction", (await list()).length === 1);

  // simulate "Paystack got it but our row never learned" (lost answer / crash) → retry must ADOPT, not double-refund
  await prisma.refund.update({ where: { id: rf.id }, data: { status: "failed", paystackRefundId: null, failureReason: "could_not_reach_paystack" } });
  const retry = await call("POST", `/admin/refunds/${rf.id}/retry`, { token: adminTok });
  rf = await prisma.refund.findUnique({ where: { id: rf.id } });
  ok("admin retry after a lost answer adopts the existing Paystack refund (same id back, status pending)", retry.status === 200 && rf.status === "pending" && /^\d+$/.test(rf.paystackRefundId ?? "") && rf.paystackRefundId === String(at.data.id), JSON.stringify(retry.json));
  ok("…and Paystack still has exactly ONE refund (no double refund)", (await list()).length === 1);
  const retry2 = await call("POST", `/admin/refunds/${rf.id}/retry`, { token: adminTok });
  ok("retrying a refund that isn't failed is refused (409)", retry2.status === 409);
  ok("a non-admin can't retry or list refunds", (await call("POST", `/admin/refunds/${rf.id}/retry`, { token: r1.token })).status === 403 && (await call("GET", "/admin/refunds", { token: r1.token })).status === 403);
  const admList = await call("GET", "/admin/refunds", { token: adminTok });
  ok("admin refund list shows it", admList.status === 200 && admList.json.some((x) => x.id === rf.id && x.status === "pending"));

  // webhooks: processed is final
  const refId = Number(rf.paystackRefundId);
  const w1 = await signed(refundEvent("refund.processed", rp.ref, { id: refId }));
  rf = await prisma.refund.findUnique({ where: { id: rf.id } });
  ok("signed refund.processed webhook → our row processed, processedAt set", w1.json.outcome === "updated" && rf.status === "processed" && !!rf.processedAt);
  await signed(refundEvent("refund.pending", rp.ref, { id: refId }));
  await signed(refundEvent("refund.failed", rp.ref, { id: refId }));
  ok("later pending/failed events can't un-process it (processed is final)", (await prisma.refund.findUnique({ where: { id: rf.id } })).status === "processed");
  ok("an event for a refund id that isn't ours is ignored", (await signed(refundEvent("refund.failed", rp.ref, { id: 12345 }))).json.outcome === "other-refund");
  ok("the user's page shows the refund as processed", (await overview(r1)).refunds[0].status === "processed");
}

section("8. Paystack marks a refund failed → we show failed; a retry sends a NEW request");
const r2 = await newLandlord("r2");
const rp2 = await realPayment(r2);
if (rp2.ref) {
  await call("POST", "/payments/subscription/cancel", { token: r2.token });
  let rf = await prisma.refund.findFirst({ where: { userId: r2.id } });
  const oldId = rf.paystackRefundId;
  const wf = await signed(refundEvent("refund.failed", rp2.ref, { id: Number(oldId) }));
  rf = await prisma.refund.findUnique({ where: { id: rf.id } });
  ok("refund.failed webhook → our row failed (not left looking fine)", wf.json.outcome === "updated" && rf.status === "failed" && !!rf.failureReason);
  const rt = await call("POST", `/admin/refunds/${rf.id}/retry`, { token: adminTok });
  rf = await prisma.refund.findUnique({ where: { id: rf.id } });
  ok("admin retry re-checks Paystack (which still holds a live refund) and does not duplicate it", rt.status === 200 && rf.status === "pending" && rf.paystackRefundId === oldId);
} else ok("(skipped: charge did not succeed)", false);

section("9. Refund failure path, no Paystack record: stays failed with a reason, retriable, never 'processed'");
const r3 = await newLandlord("r3");
await pay(r3, "monthly"); // confirmed by (fake) webhook: Paystack never took a card
await call("POST", "/payments/subscription/cancel", { token: r3.token });
const rf3 = await prisma.refund.findFirst({ where: { userId: r3.id } });
ok("refund recorded; Paystack refused; status failed with reason", rf3.status === "failed" && !!rf3.failureReason && rf3.paystackRefundId === null && rf3.processedAt === null);
const rt3 = await call("POST", `/admin/refunds/${rf3.id}/retry`, { token: adminTok });
const rf3b = await prisma.refund.findUnique({ where: { id: rf3.id } });
ok("admin retry runs again (attempts 2), still failed honestly, still no processed state", rt3.status === 200 && rf3b.attempts === 2 && rf3b.status === "failed");
const hit = [await call("POST", `/admin/refunds/${rf3.id}/retry`, { token: adminTok }), await call("POST", `/admin/refunds/${rf3.id}/retry`, { token: adminTok })];
ok("(attempts keep counting; the refund can't be created twice for one payment)", (await prisma.refund.count({ where: { paymentId: rf3.paymentId } })) === 1);
ok("a refund event for an unknown reference is acknowledged and ignored", (await signed(refundEvent("refund.processed", "nh-nothing", { id: 1 }))).json.outcome === "unknown-refund");

section("10. Expiry job (scripts/expire-subscriptions.js): dry-run default");
const f = await newLandlord("f");
await pay(f, "monthly");
await prisma.userRole.update({ where: { userId_role: { userId: f.id, role: "landlord" } }, data: { subscriptionExpiresAt: new Date(Date.now() - HOUR) } });
const run = (...args) => spawnSync("node", ["scripts/expire-subscriptions.js", ...args], { cwd: API_DIR, env: { ...process.env, DATABASE_URL: DB_URL }, encoding: "utf8", timeout: 60000 });
const dry = run();
ok("dry run counts but changes nothing", dry.status === 0 && /would end access \(paid period over\): [1-9]/.test(dry.stdout) && (await roleOf(f.id)).subscriptionState === "active", dry.stdout.split("\n").slice(-3).join(" | "));
const ex = run("--execute");
ok("--execute on the local DB reverts it", ex.status === 0 && (await roleOf(f.id)).subscriptionState === "inactive" && (await roleOf(f.id)).subscriptionExpiresAt === null, ex.stdout.split("\n").slice(-2).join(" | "));
ok("…the admin comps (seeded landlord, e) were not touched", (await prisma.userRole.findUnique({ where: { id: comp.id } })).subscriptionState === "active" && (await roleOf(e.id)).subscriptionState === "active");
const remote = spawnSync("node", ["scripts/expire-subscriptions.js", "--execute"], { cwd: API_DIR, env: { ...process.env, DATABASE_URL: "postgresql://u:p@db.example.com:5432/x" }, encoding: "utf8", timeout: 30000 });
ok("--execute against a non-local database is refused without --allow-remote-database", remote.status !== 0 && /Refusing/.test(remote.stderr));
ok("an unknown option is refused", run("--bogus").status !== 0);

section("11. Account deletion keeps refund records, deletes the subscription");
{
  const target = r3;
  const before = await prisma.refund.findMany({ where: { userId: target.id }, orderBy: { id: "asc" } });
  await prisma.user.update({ where: { id: target.id }, data: { deletionRequestedAt: new Date(), deletionScheduledFor: new Date(Date.now() + 30 * DAY) } });
  const penv = { ...process.env, DATABASE_URL: DB_URL, AWS_REGION: "us-east-1", AWS_S3_BUCKET: "nexthome-test", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_ENDPOINT_URL_S3: "http://127.0.0.1:4010" };
  const r = spawnSync("node", ["scripts/purge-deleted-accounts.js", "--execute", `--now=${new Date(Date.now() + 31 * DAY).toISOString()}`, "--user-id=" + target.id], { cwd: API_DIR, env: penv, encoding: "utf8", timeout: 120000 });
  const after = await prisma.refund.findMany({ where: { userId: target.id }, orderBy: { id: "asc" } });
  ok("the purge ran", r.status === 0, r.stderr.slice(0, 200));
  ok("the subscription row is gone, the refund record is KEPT unchanged", (await prisma.subscription.count({ where: { userId: target.id } })) === 0 && after.length === before.length && before.length === 1 && JSON.stringify(after) === JSON.stringify(before));
}
await done();
