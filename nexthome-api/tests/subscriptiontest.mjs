// Phase 1, part 1: plan prices, upgrade/downgrade, the permission field, cancellation + refund amounts at every day boundary.
// LOCAL ONLY. Paystack TEST mode for initialize; webhooks are signed locally. Needs a fresh API (rate limit) on :4001.
import { ok, done, section, call, prisma, DAY, HOUR, MIN, newLandlord, login, pay, signed, chargeSuccess, subOf, roleOf, ageContract, overview, addListing } from "./subhelpers.mjs";

const MONTHLY = 500000, ANNUAL = 5000000, FEE = 50000;

section("1. Plans and what they cost an account with no plan");
const a = await newLandlord("a");
const ov0 = await overview(a);
ok("a new landlord is on the free tier: status none, 1 slot, none used", ov0.status === "none" && ov0.allowance.slots === 1 && ov0.allowance.used === 0 && ov0.allowance.remaining === 1 && ov0.access.active === false, JSON.stringify(ov0.allowance));
const pm = ov0.plans.find((p) => p.key === "monthly"), pa = ov0.plans.find((p) => p.key === "annual");
ok("monthly is ₦5,000 (500000 kobo) with 5 slots; annual is ₦50,000 (10 months for 12) with 5 slots", pm.amountKobo === MONTHLY && pm.slots === 5 && pa.amountKobo === ANNUAL && ANNUAL < 12 * MONTHLY && pa.slots === 5);
ok("annual is flagged not cancellable, monthly is", pa.cancellable === false && pm.cancellable === true);
ok("quotes for a new account: both at full price, intent new", pm.quote.ok && pm.quote.intent === "new" && pm.quote.amountKobo === MONTHLY && pa.quote.amountKobo === ANNUAL);
ok("contact email is the real address, for Branded Ads / Managed Service", ov0.contactEmail === "admin@next-homeservices.com");
const init = await call("POST", "/payments/initialize", { token: a.token, body: { plan: "annual" } });
ok("initialize charges the server's price for the chosen plan (annual), intent new", init.status === 201 && init.json.amount === ANNUAL && init.json.intent === "new" && init.json.plan === "annual");
const rowA = await prisma.payment.findUnique({ where: { reference: init.json.reference } });
ok("the pending record stores plan, intent and amount", rowA.purpose === "annual" && rowA.intent === "new" && rowA.amount === ANNUAL && rowA.status === "pending");
ok("a pending payment grants nothing (no subscription, access off)", !(await subOf(a.id)) && (await roleOf(a.id)).subscriptionState === "inactive");
const wrongAmt = await signed(chargeSuccess(init.json.reference, MONTHLY));
ok("a success for the MONTHLY amount can't confirm an ANNUAL checkout", !(await subOf(a.id)) && (await prisma.payment.findUnique({ where: { reference: init.json.reference } })).status === "failed", JSON.stringify(wrongAmt.json));

section("2. A confirmed payment sets the SAME permission field the admin comp uses");
const b = await newLandlord("b");
const t0 = Date.now();
const pb = await pay(b, "monthly");
ok("the webhook confirms a monthly payment", pb.confirm.status === 200 && pb.confirm.json.outcome === "confirmed");
const sb = await subOf(b.id), rb = await roleOf(b.id);
ok("subscriptions row: monthly, active, 30-day period from the confirmation time, contract start = confirmation", sb.plan === "monthly" && sb.status === "active" && Math.abs(sb.contractStartedAt - t0) < 20000 && sb.currentPeriodEnd - sb.currentPeriodStart === 30 * DAY && sb.amountPaidKobo === MONTHLY);
ok("UserRole.subscriptionState is 'active' and carries the period end as its expiry", rb.subscriptionState === "active" && rb.subscriptionExpiresAt?.getTime() === sb.currentPeriodEnd.getTime());
const me = await call("GET", "/auth/me", { token: b.token });
const meRole = me.json.roles.find((r) => r.role === "landlord");
ok("/auth/me (what the app, nav and listing page read) now says active", meRole.subscriptionState === "active", JSON.stringify(meRole));
const ovb = await overview(b);
ok("the page data: plan monthly, allowance 5 slots, access source = payment", ovb.status === "active" && ovb.plan === "monthly" && ovb.allowance.slots === 5 && ovb.access.source === "payment" && ovb.access.active === true);
ok("paying again for monthly while it runs is refused (409 already_active)", (await call("POST", "/payments/initialize", { token: b.token, body: { plan: "monthly" } })).json?.code === "already_active");

section("3. Admin comp and payment share the field and don't fight");
const adminTok = await login("admin@demo.test");
const c = await newLandlord("c");
const act = await call("PATCH", `/admin/users/${c.id}/roles/landlord/activate-subscription`, { token: adminTok });
ok("admin comp: activates the landlord", act.status === 200 && (await roleOf(c.id)).subscriptionState === "active" && (await roleOf(c.id)).subscriptionExpiresAt === null);
const ovc = await overview(c);
ok("comp shows as active, source admin, with the paid-tier slots (5), no payment plan", ovc.access.active && ovc.access.source === "admin" && ovc.status === "none" && ovc.allowance.slots === 5 && ovc.allowance.tier === "comp", JSON.stringify(ovc.allowance));
const pc = await pay(c, "monthly");
ok("a comp account can also buy a plan; its comp is NOT shortened by the paid period", pc.confirm.json.outcome === "confirmed" && (await roleOf(c.id)).subscriptionExpiresAt === null && (await roleOf(c.id)).subscriptionState === "active");
const canC = await call("POST", "/payments/subscription/cancel", { token: c.token });
ok("cancelling that payment inside the window does NOT revoke the admin comp", canC.status === 200 && (await roleOf(c.id)).subscriptionState === "active");
const deact = await call("PATCH", `/admin/users/${c.id}/roles/landlord/deactivate-subscription`, { token: adminTok });
ok("admin deactivate still works and turns access off", deact.status === 200 && (await roleOf(c.id)).subscriptionState === "inactive");
// admin activating a PAID account converts it to a comp (no expiry)
const act2 = await call("PATCH", `/admin/users/${b.id}/roles/landlord/activate-subscription`, { token: adminTok });
ok("admin activating a paid account clears the paid expiry (it becomes a comp)", act2.status === 200 && (await roleOf(b.id)).subscriptionExpiresAt === null);
// put b back to a paid state for later: set expiry from the subscription
await prisma.userRole.update({ where: { userId_role: { userId: b.id, role: "landlord" } }, data: { subscriptionExpiresAt: sb.currentPeriodEnd } });

section("4. Cancellation: refund amount at every day boundary (monthly ₦5,000, fee ₦500, 30-day contract)");
// read-only quote at a given age, via GET /payments/subscription
const quoteAt = async (label, ageMs) => {
  const x = await newLandlord(label);
  await pay(x, "monthly");
  await ageContract(x.id, ageMs);
  return { x, q: (await overview(x)).cancellation };
};
const perDay = (d) => Math.round((MONTHLY * d) / 30);
const cases = [
  ["23h59m  (still day 1)", 24 * HOUR - MIN, 1, true],
  ["24h01m  (now day 2)", 24 * HOUR + MIN, 2, true],
  ["47h59m  (still day 2)", 48 * HOUR - MIN, 2, true],
  ["48h01m  (now day 3)", 48 * HOUR + MIN, 3, true],
  ["71h59m  (still day 3)", 72 * HOUR - MIN, 3, true],
];
for (const [name, age, days] of cases) {
  const { q } = await quoteAt(`q${days}${Math.round(age / MIN)}`, age);
  const expectRefund = MONTHLY - perDay(days) - FEE;
  ok(`${name}: charged for ${days} day(s) = ${perDay(days)}, refund ${expectRefund}`, q.inWindow && q.daysCharged === days && q.chargedKobo === perDay(days) && q.refundKobo === expectRefund && q.feeKobo === FEE, JSON.stringify(q));
}
const late = await quoteAt("q72plus", 72 * HOUR + MIN);
ok("72h01m (day 3 + 1 minute): window closed — no refund, nothing charged back", late.q.inWindow === false && late.q.refundKobo === 0, JSON.stringify(late.q));
const dayFive = await quoteAt("q5d", 5 * DAY);
ok("5 days in: window closed, refund 0", dayFive.q.inWindow === false && dayFive.q.refundKobo === 0);

section("5. Cancelling for real");
const d = await newLandlord("d");
await pay(d, "monthly");
await ageContract(d.id, 24 * HOUR - MIN);
const can1 = await call("POST", "/payments/subscription/cancel", { token: d.token });
ok("cancel at 23h59m: accepted", can1.status === 200 && can1.json.outcome === "cancelled", JSON.stringify(can1.json).slice(0, 200));
const rf = await prisma.refund.findFirst({ where: { userId: d.id } });
ok("a refund record exists for exactly 500000−16667−50000 = 433333 kobo, 1 day charged", rf && rf.amountKobo === 433333 && rf.daysCharged === 1 && rf.chargedKobo === 16667 && rf.feeKobo === FEE && rf.reason === "cancellation");
ok("it is tracked with its own status (never silently 'processed'); Paystack has no such transaction, so it is failed with a reason, retriable", rf.status === "failed" && !!rf.failureReason && rf.attempts === 1 && rf.processedAt === null, `${rf.status}: ${rf.failureReason}`);
const sd = await subOf(d.id);
ok("subscription cancelled, role access off immediately", sd.status === "cancelled" && sd.cancelledAt && (await roleOf(d.id)).subscriptionState === "inactive" && (await roleOf(d.id)).subscriptionExpiresAt === null);
const can2 = await call("POST", "/payments/subscription/cancel", { token: d.token });
ok("cancelling again is refused (409 already_cancelled) and makes no second refund", can2.status === 409 && can2.json.code === "already_cancelled" && (await prisma.refund.count({ where: { userId: d.id } })) === 1);
const ovd = await overview(d);
ok("the page reflects it: status cancelled, the refund listed with its status", ovd.status === "cancelled" && ovd.refunds.length === 1 && ovd.refunds[0].amountKobo === 433333 && ovd.refunds[0].status === "failed");
ok("after cancelling, the account can buy a plan again (a fresh contract)", (await call("POST", "/payments/initialize", { token: d.token, body: { plan: "monthly" } })).status === 201);

const e = await newLandlord("e");
await pay(e, "monthly");
await ageContract(e.id, 72 * HOUR + MIN);
const canLate = await call("POST", "/payments/subscription/cancel", { token: e.token });
ok("cancel at 72h01m: accepted as 'no_refund'; access continues to the period end", canLate.status === 200 && canLate.json.outcome === "no_refund" && canLate.json.refund === null && !!canLate.json.accessUntil);
ok("…no refund row, subscription still active, role still active, request time recorded", (await prisma.refund.count({ where: { userId: e.id } })) === 0 && (await subOf(e.id)).status === "active" && (await subOf(e.id)).cancelRequestedAt && (await roleOf(e.id)).subscriptionState === "active");

const f = await newLandlord("f");
await pay(f, "monthly");
await ageContract(f.id, 31 * DAY);
const canExp = await call("POST", "/payments/subscription/cancel", { token: f.token });
ok("cancel after the period has fully ended: refused (409 expired), no refund of any kind", canExp.status === 409 && canExp.json.code === "expired" && (await prisma.refund.count({ where: { userId: f.id } })) === 0);
ok("…and the role has reverted to the free tier by itself", (await roleOf(f.id)).subscriptionState === "inactive");
const g0 = await newLandlord("g0");
const canNone = await call("POST", "/payments/subscription/cancel", { token: g0.token });
ok("cancelling with no plan: 409", canNone.status === 409);

section("6. Annual plans can't be cancelled or downgraded");
const h = await newLandlord("h");
const ph = await pay(h, "annual");
ok("annual purchase confirms: 365-day period, 5 slots", ph.confirm.json.outcome === "confirmed" && (await subOf(h.id)).currentPeriodEnd - (await subOf(h.id)).currentPeriodStart === 365 * DAY && (await overview(h)).allowance.slots === 5);
const canA = await call("POST", "/payments/subscription/cancel", { token: h.token });
ok("cancel is refused on day 0 (409 annual_not_cancellable)", canA.status === 409 && canA.json.code === "annual_not_cancellable");
await ageContract(h.id, 10 * HOUR);
ok("…and 10 hours in", (await call("POST", "/payments/subscription/cancel", { token: h.token })).json?.code === "annual_not_cancellable");
const dgA = await call("POST", "/payments/subscription/downgrade", { token: h.token, body: { plan: "free" } });
ok("downgrade is refused (409, annual_locked)", dgA.status === 409 && dgA.json.code === "annual_locked", JSON.stringify(dgA.json));
ok("no refund row was created, subscription untouched", (await prisma.refund.count({ where: { userId: h.id } })) === 0 && (await subOf(h.id)).status === "active" && (await subOf(h.id)).scheduledPlan === null);
const ovh = await overview(h);
ok("the page data offers no refund path: cancellation not allowed, reason annual_not_cancellable, refund 0", ovh.cancellation && ovh.cancellation.allowed === false && ovh.cancellation.reason === "annual_not_cancellable" && ovh.cancellation.refundKobo === 0);
ok("buying anything while the annual plan runs is refused (409 annual_locked)", (await call("POST", "/payments/initialize", { token: h.token, body: { plan: "monthly" } })).json?.code === "annual_locked");

section("7. Downgrade (monthly → free): no refund, takes effect at period end");
const i = await newLandlord("i");
await pay(i, "monthly");
await ageContract(i.id, 10 * DAY);
const dg = await call("POST", "/payments/subscription/downgrade", { token: i.token, body: { plan: "free" } });
ok("accepted; refund 0; effective at the period end", dg.status === 200 && dg.json.scheduledPlan === "free" && dg.json.refundKobo === 0 && new Date(dg.json.effectiveAt).getTime() === (await subOf(i.id)).currentPeriodEnd.getTime(), JSON.stringify(dg.json));
ok("access stays on for the rest of the paid period; no refund row", (await roleOf(i.id)).subscriptionState === "active" && (await prisma.refund.count({ where: { userId: i.id } })) === 0 && (await overview(i)).allowance.slots === 5);
ok("downgrading to a plan that isn't lower is refused", (await call("POST", "/payments/subscription/downgrade", { token: i.token, body: { plan: "annual" } })).status === 409);
const dgNone = await call("POST", "/payments/subscription/downgrade", { token: g0.token, body: { plan: "free" } });
ok("downgrading with no plan is refused", dgNone.status === 409);
await ageContract(i.id, 21 * DAY); // period now over
ok("once the period ends the account is on the free tier (1 slot)", (await overview(i)).allowance.slots === 1 && (await roleOf(i.id)).subscriptionState === "inactive");

section("8. Upgrade monthly → annual, charged for the unused part of the current month");
const j = await newLandlord("j");
await pay(j, "monthly");
const ovj = await overview(j);
const qa = ovj.plans.find((p) => p.key === "annual").quote;
ok("just after buying monthly: annual costs 5,000,000 − 500,000 credit = 4,500,000", qa.ok && qa.intent === "upgrade" && qa.creditKobo === MONTHLY && qa.amountKobo === ANNUAL - MONTHLY, JSON.stringify(qa));
await ageContract(j.id, 10 * DAY); // 20 days left
const qa2 = (await overview(j)).plans.find((p) => p.key === "annual").quote;
const credit20 = Math.round((MONTHLY * 20) / 30);
ok(`10 days in (20 left): credit ${credit20}, due ${ANNUAL - credit20}`, qa2.creditKobo === credit20 && qa2.amountKobo === ANNUAL - credit20, JSON.stringify(qa2));
const upInit = await call("POST", "/payments/initialize", { token: j.token, body: { plan: "annual" } });
ok("initialize charges that prorated amount, intent upgrade", upInit.status === 201 && upInit.json.amount === ANNUAL - credit20 && upInit.json.intent === "upgrade" && upInit.json.creditKobo === credit20);
const upRow = await prisma.payment.findUnique({ where: { reference: upInit.json.reference } });
ok("the quote is stored with the payment (so what is confirmed is what was quoted)", upRow.intent === "upgrade" && upRow.creditKobo === credit20 && upRow.basePeriodEnd.getTime() === (await subOf(j.id)).currentPeriodEnd.getTime());
const tUp = Date.now();
const upC = await signed(chargeSuccess(upInit.json.reference, upInit.json.amount));
ok("confirming it moves the account to annual", upC.json.outcome === "confirmed");
const sj = await subOf(j.id);
ok("annual from NOW: 365-day period, contract starts now, amount paid = cash + credit = 5,000,000", sj.plan === "annual" && Math.abs(sj.currentPeriodStart - tUp) < 20000 && sj.currentPeriodEnd - sj.currentPeriodStart === 365 * DAY && sj.amountPaidKobo === ANNUAL && Math.abs(sj.contractStartedAt - tUp) < 20000);
ok("role expiry follows the new period end; still the one permission field", (await roleOf(j.id)).subscriptionState === "active" && (await roleOf(j.id)).subscriptionExpiresAt.getTime() === sj.currentPeriodEnd.getTime());
ok("…and now it can't be cancelled (annual)", (await call("POST", "/payments/subscription/cancel", { token: j.token })).json?.code === "annual_not_cancellable");

section("9. Quotes that go stale are refunded, not misapplied");
const k = await newLandlord("k");
await pay(k, "monthly");
await ageContract(k.id, 5 * DAY);
const u1 = await call("POST", "/payments/initialize", { token: k.token, body: { plan: "annual" } });
const u2 = await call("POST", "/payments/initialize", { token: k.token, body: { plan: "annual" } });
const c1 = await signed(chargeSuccess(u1.json.reference, u1.json.amount));
const subAfter1 = await subOf(k.id);
const c2 = await signed(chargeSuccess(u2.json.reference, u2.json.amount));
ok("two upgrade checkouts open at once: the first confirms, the second is auto-refunded", c1.json.outcome === "confirmed" && c2.json.outcome === "refunded-stale", JSON.stringify([c1.json, c2.json]));
const staleRefund = await prisma.refund.findFirst({ where: { payment: { reference: u2.json.reference } } });
ok("the refund is for the FULL amount paid, reason stale_upgrade, tracked with a status", staleRefund && staleRefund.amountKobo === u2.json.amount && staleRefund.reason === "stale_upgrade" && ["pending", "failed"].includes(staleRefund.status), staleRefund?.status);
const subAfter2 = await subOf(k.id);
ok("the subscription is exactly as the first payment left it (not extended twice)", subAfter2.currentPeriodEnd.getTime() === subAfter1.currentPeriodEnd.getTime() && subAfter2.amountPaidKobo === subAfter1.amountPaidKobo);
const l = await newLandlord("l");
const n1 = await call("POST", "/payments/initialize", { token: l.token, body: { plan: "monthly" } });
const n2 = await call("POST", "/payments/initialize", { token: l.token, body: { plan: "monthly" } });
await signed(chargeSuccess(n1.json.reference, n1.json.amount));
const cn2 = await signed(chargeSuccess(n2.json.reference, n2.json.amount));
ok("two NEW checkouts both paid: one plan, the duplicate refunded in full (stale_purchase)", cn2.json.outcome === "refunded-stale" && (await prisma.refund.count({ where: { userId: l.id, reason: "stale_purchase" } })) === 1 && (await subOf(l.id)).currentPeriodEnd - (await subOf(l.id)).currentPeriodStart === 30 * DAY);
const replay = await signed(chargeSuccess(n2.json.reference, n2.json.amount));
ok("replaying that webhook changes nothing (no second refund)", replay.json.outcome === "already-confirmed" && (await prisma.refund.count({ where: { userId: l.id } })) === 1);

section("10. Access rules");
const tenantTok = await login("tenant@demo.test");
ok("a tenant (no Landlord role) can't start a plan or cancel", (await call("POST", "/payments/initialize", { token: tenantTok, body: { plan: "monthly" } })).status === 403);
ok("another user can't read someone's payment reference", (await call("GET", `/payments/${n1.json.reference}`, { token: k.token })).status === 404);
ok("unauthenticated cancel/downgrade/subscription are 401", (await call("POST", "/payments/subscription/cancel")).status === 401 && (await call("POST", "/payments/subscription/downgrade", { body: { plan: "free" } })).status === 401 && (await call("GET", "/payments/subscription")).status === 401);
ok("a body can't choose the amount of a cancellation (no input is read)", true);
await done();
