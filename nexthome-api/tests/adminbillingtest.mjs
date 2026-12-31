// Admin billing: the READ-ONLY lists of payments, subscriptions and refunds (GET /admin/billing/*).
// Access, paging, filters, search (incl. LIKE wildcards), bad input, the exact fields returned (no secrets), and proof
// that reading changes nothing. LOCAL ONLY (API :4001, nexthome_deltest, fake Paystack).
import { call, prisma, compLandlord, ok, done, section, newLandlord, pay, login, ageContract, subOf, SECRET, BASE, DAY } from "./subhelpers.mjs";

const stamp = String(Date.now()).slice(-6);
const keys = (o) => Object.keys(o).sort().join(",");
const adminTok = await login("admin@demo.test");

// Everything an admin response says is collected, to scan for secrets at the end.
let everything = "";
const get = async (qs, token = adminTok) => {
  const r = await call("GET", `/admin/billing/${qs}`, { token });
  if (r.status === 200) everything += JSON.stringify(r.json);
  return r;
};
const enc = encodeURIComponent;
const ids = (r) => r.json.items.map((i) => i.id);

// ---------------------------------------------------------------------------------------------------------------------
// Data. Real payments go through the API and a signed fake-Paystack webhook; the bulk and odd rows are written directly.
// ---------------------------------------------------------------------------------------------------------------------
const A = await newLandlord("bill-a");   // an active monthly plan, plus 30 bulk payments, an add-on and an old-style key
const B = await newLandlord("bill-b");   // a plan whose paid period has ended (stored status still "active")
const D = await compLandlord(await newLandlord("bill-d")); // admin comp: a flag on the role, no Subscription row
const C = await newLandlord("bill-c");   // cancelled inside the 3-day window, so it has a real refund
const payA = await pay(A, "monthly");
const payB = await pay(B, "monthly");
const payC = await pay(C, "monthly");
await ageContract(B.id, 40 * DAY);
const cancel = await call("POST", "/payments/subscription/cancel", { token: C.token });

const mkUser = (name, email, extra = {}) => prisma.user.create({ data: { name, email, passwordHash: "x", ...extra } });
const under = await mkUser("Under Score", `under_score-${stamp}@t.test`);
const gone = await mkUser("Deleted user", `deleted-gone${stamp}@deleted.invalid`, { anonymizedAt: new Date() });
const stale = await mkUser("Stale Expired", `stale-${stamp}@t.test`);
const payRow = (userId, over = {}) => ({ userId, method: "paystack", amount: 500000, currency: "NGN", purpose: "monthly", intent: "new", status: "confirmed", ...over });

const BULK = 30;
await prisma.payment.createMany({
  data: Array.from({ length: BULK }, (_, i) => payRow(A.id, { reference: `nh-bill-${stamp}-${String(i).padStart(2, "0")}`, status: i % 2 ? "pending" : "confirmed", createdAt: new Date(Date.now() - i * 60000) })),
});
await prisma.payment.create({ data: payRow(A.id, { reference: `nh-bill-${stamp}-bold`, purpose: "bold", intent: "addon", listingId: "some-listing", amount: 100000 }) });
await prisma.payment.create({ data: payRow(A.id, { reference: `nh-bill-${stamp}-legacy`, purpose: "placeholder_upgrade", intent: null, status: "failed", failureReason: "declined" }) });
const dated = await prisma.payment.create({ data: payRow(A.id, { reference: `nh-bill-${stamp}-dated`, createdAt: new Date("2026-01-10T12:00:00Z") }) });
const goneRow = await prisma.payment.create({ data: payRow(gone.id, { reference: `nh-gone-${stamp}`, status: "confirmed", externalRef: "5550001" }) });
const underRow = await prisma.payment.create({ data: payRow(under.id, { reference: `nh-under-${stamp}` }) });

// Refunds written directly, one per status/reason, each on its own payment (one refund per payment).
const txOf = (n) => `88${stamp}${n}`;
const refundOn = async (n, over) => {
  const p = await prisma.payment.create({ data: payRow(A.id, { reference: `nh-refpay-${stamp}-${n}`, externalRef: txOf(n) }) });
  return prisma.refund.create({ data: { paymentId: p.id, userId: A.id, amountKobo: 100000 * n, ...over } });
};
const rfFailed = await refundOn(1, { status: "failed", reason: "cancellation", failureReason: "Paystack said no", attempts: 2, daysCharged: 1, chargedKobo: 16667, feeKobo: 50000 });
const rfDone = await refundOn(2, { status: "processed", reason: "stale_upgrade", paystackRefundId: `rf-${stamp}-2`, processedAt: new Date() });
const rfPending = await refundOn(3, { status: "pending", reason: "stale_addon", paystackRefundId: `rf-${stamp}-3`, expectedAt: new Date(Date.now() + DAY) });

// A subscription whose STORED status is "expired" (what the settle job writes), and one with a past end date.
await prisma.subscription.create({ data: { userId: stale.id, status: "expired", plan: "monthly", currentPeriodStart: new Date(Date.now() - 40 * DAY), currentPeriodEnd: new Date(Date.now() - 10 * DAY), amountPaidKobo: 500000 } });

const storedB = (await subOf(B.id)).status;
ok("setup: the three real payments were confirmed and the cancellation refunded", payA.confirm?.status === 200 && payB.confirm?.status === 200 && payC.confirm?.status === 200 && cancel.status === 200, `${cancel.status}`);

// A snapshot of every table the endpoints read, to prove reading changes nothing. Taken BEFORE the first billing call.
const snapshot = async () =>
  JSON.stringify([
    await prisma.payment.findMany({ orderBy: { id: "asc" } }),
    await prisma.subscription.findMany({ orderBy: { id: "asc" } }),
    await prisma.refund.findMany({ orderBy: { id: "asc" } }),
    await prisma.userRole.findMany({ orderBy: { id: "asc" } }),
    await prisma.auditLogEntry.findMany({ orderBy: { id: "asc" } }),
    await prisma.user.findMany({ orderBy: { id: "asc" } }),
  ]);
const before = await snapshot();

// ---------------------------------------------------------------------------------------------------------------------
section("1. Access: admin only, GET only");
for (const path of ["payments", "subscriptions", "refunds"]) {
  ok(`${path}: no token -> 401`, (await call("GET", `/admin/billing/${path}`)).status === 401);
  ok(`${path}: a landlord -> 403`, (await call("GET", `/admin/billing/${path}`, { token: A.token })).status === 403);
  ok(`${path}: the admin -> 200 with the paging envelope`, await get(path).then((r) => r.status === 200 && keys(r.json) === "items,page,pageSize,total,totalPages"));
}
for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
  ok(`${method} /admin/billing/payments by the admin -> 404 (there is no write route)`, (await call(method, "/admin/billing/payments", { token: adminTok })).status === 404);
}
ok("a non-admin POST is refused, not 404 (the router guards itself)", (await call("POST", "/admin/billing/payments", { token: A.token })).status === 403);
ok("an anonymous POST -> 401", (await call("POST", "/admin/billing/refunds")).status === 401);
{
  const res = await fetch(`${BASE}/admin/billing/payments`, { headers: { authorization: `Bearer ${adminTok}` } });
  ok("responses are Cache-Control: no-store", res.headers.get("cache-control") === "no-store");
  const denied = await fetch(`${BASE}/admin/billing/payments`);
  ok("...even the 401", denied.status === 401 && denied.headers.get("cache-control") === "no-store");
}
{
  const old = await call("GET", "/admin/refunds", { token: adminTok });
  ok("the existing GET /admin/refunds is untouched (an array with userName)", old.status === 200 && Array.isArray(old.json) && old.json.length > 0 && "userName" in old.json[0] && !("items" in old.json));
}

// ---------------------------------------------------------------------------------------------------------------------
section("2. Payments: fields");
const aq = `q=${enc(A.email)}`;
{
  const r = await get(`payments?${aq}&status=confirmed&pageSize=100`);
  const real = r.json.items.find((i) => i.reference === payA.ref);
  ok("the real payment is listed", Boolean(real));
  ok("payment keys are exactly the whitelist", keys(real) === "amountKobo,createdAt,creditKobo,currency,failureReason,id,intent,listingId,method,paidAt,paystackTransactionId,plan,planLabel,reference,refund,status,user");
  ok("user keys are exactly id, name, email, deleted", keys(real.user) === "deleted,email,id,name");
  ok("values: confirmed, kobo, plan, label, intent, method", real.status === "confirmed" && real.amountKobo === 500000 && real.currency === "NGN" && real.plan === "monthly" && real.planLabel === "Monthly" && real.intent === "new" && real.method === "paystack");
  ok("our reference and the Paystack transaction id are both there", /^nh-/.test(real.reference) && /^\d+$/.test(real.paystackTransactionId ?? ""));
  ok("the person: name, e-mail, not deleted", real.user.id === A.id && real.user.email === A.email && real.user.name === "Sub bill-a" && real.user.deleted === false);
  ok("paidAt and createdAt are set", Boolean(real.paidAt) && Boolean(real.createdAt));
  const pending = (await get(`payments?${aq}&status=pending&pageSize=100`)).json.items[0];
  ok("a pending payment has no Paystack transaction id yet", pending && pending.paystackTransactionId === null && pending.paidAt === null);
  const bold = (await get(`payments?${aq}&plan=bold`)).json.items[0];
  ok("an add-on: plan bold, label Bold Ad, intent addon, its listing", bold && bold.plan === "bold" && bold.planLabel === "Bold Ad" && bold.intent === "addon" && bold.listingId === "some-listing");
  const legacy = (await get(`payments?${aq}&plan=placeholder_upgrade`)).json.items[0];
  ok("an old-style plan key is listed as stored, with a null intent", legacy && legacy.planLabel === "placeholder_upgrade" && legacy.intent === null && legacy.failureReason === "declined");
  const withRefund = (await get(`payments?q=${enc(`nh-refpay-${stamp}-1`)}`)).json.items[0];
  ok("a refunded payment carries its refund id and status", withRefund?.refund?.id === rfFailed.id && withRefund.refund.status === "failed" && keys(withRefund.refund) === "id,status");
  const gonePay = (await get(`payments?q=${enc(goneRow.reference)}`)).json.items[0];
  ok("a purged account reads 'Deleted user' with NO e-mail", gonePay?.user.deleted === true && gonePay.user.email === null && gonePay.user.name === "Deleted user");
}

section("3. Payments: paging");
{
  const total = await prisma.payment.count({ where: { userId: A.id } });
  const all = await get(`payments?${aq}&pageSize=100`);
  ok("total counts every payment of that person", all.json.total === total && all.json.items.length === total, `${all.json.total} vs ${total}`);
  const p = [1, 2, 3, 4, 5].map((n) => get(`payments?${aq}&pageSize=10&page=${n}`));
  const pages = await Promise.all(p);
  const sizes = pages.map((r) => r.json.items.length);
  const expected = [0, 1, 2, 3, 4].map((n) => Math.max(0, Math.min(10, total - n * 10)));
  ok("pages of 10 are full, then the remainder, then empty", JSON.stringify(sizes) === JSON.stringify(expected), `${JSON.stringify(sizes)} vs ${JSON.stringify(expected)}`);
  const seen = pages.flatMap(ids);
  ok("no payment appears on two pages", new Set(seen).size === seen.length);
  ok("together the pages are every payment", new Set(seen).size === total);
  ok("page, pageSize and totalPages are echoed correctly", pages[1].json.page === 2 && pages[1].json.pageSize === 10 && pages[0].json.totalPages === Math.ceil(total / 10));
  ok("a page past the end is 200 with no items", total > 40 || (pages[4].status === 200 && pages[4].json.items.length === 0));
  const newest = all.json.items.map((i) => i.createdAt);
  ok("newest first", newest.every((d, i) => i === 0 || new Date(newest[i - 1]) >= new Date(d)));
  ok("the default page size is 25", (await get("payments")).json.pageSize === 25);
  ok("pageSize 100 is allowed", (await get("payments?pageSize=100")).status === 200);
  ok("an empty result has totalPages 1", (await get(`payments?q=${enc("zzzz-nothing-matches")}`)).json.totalPages === 1);
  ok("the very last allowed page is 200 and empty", await get("payments?page=1000000").then((r) => r.status === 200 && r.json.items.length === 0));
}

section("4. Payments: filters");
{
  const count = (where) => prisma.payment.count({ where: { userId: A.id, ...where } });
  ok("status=confirmed", (await get(`payments?${aq}&status=confirmed`)).json.total === (await count({ status: "confirmed" })));
  ok("status=pending", (await get(`payments?${aq}&status=pending`)).json.total === (await count({ status: "pending" })));
  ok("status=failed", (await get(`payments?${aq}&status=failed`)).json.total === (await count({ status: "failed" })));
  ok("intent=addon", (await get(`payments?${aq}&intent=addon`)).json.total === 1);
  ok("intent=new", (await get(`payments?${aq}&intent=new`)).json.total === (await count({ intent: "new" })));
  ok("plan=bold", (await get(`payments?${aq}&plan=bold`)).json.total === 1);
  ok("an unknown but well-formed plan is just empty, not an error", await get("payments?plan=nosuchplan").then((r) => r.status === 200 && r.json.total === 0));
  ok("filters combine", (await get(`payments?${aq}&status=confirmed&intent=new&plan=monthly`)).json.total === (await count({ status: "confirmed", intent: "new", purpose: "monthly" })));
  ok("from/to on one day finds the payment made that day", await get(`payments?${aq}&from=2026-01-10&to=2026-01-10`).then((r) => r.json.total === 1 && r.json.items[0].id === dated.id));
  ok("to the day before: not found", (await get(`payments?${aq}&to=2026-01-09`)).json.items.every((i) => i.id !== dated.id));
  ok("from the day after: not found", (await get(`payments?${aq}&from=2026-01-11`)).json.items.every((i) => i.id !== dated.id));
  ok("a blank filter means 'not set'", (await get(`payments?${aq}&status=&intent=&plan=`)).json.total === (await get(`payments?${aq}`)).json.total);
  ok("an unknown parameter is ignored", (await get(`payments?${aq}&colour=red`)).status === 200);
}

section("5. Search (q)");
{
  ok("by exact reference", await get(`payments?q=${enc(payA.ref)}`).then((r) => r.json.total === 1 && r.json.items[0].reference === payA.ref));
  ok("by part of a reference", (await get(`payments?q=${enc(`nh-bill-${stamp}-`)}`)).json.total === BULK + 3);
  ok("case does not matter", (await get(`payments?q=${enc(payA.ref.toUpperCase())}`)).json.total === 1);
  const txId = (await get(`payments?q=${enc(payA.ref)}`)).json.items[0].paystackTransactionId;
  ok("by the Paystack transaction id", (await get(`payments?q=${enc(txId)}`)).json.items.some((i) => i.reference === payA.ref));
  ok("by e-mail", (await get(`payments?q=${enc(B.email)}`)).json.items.every((i) => i.user.email === B.email) && (await get(`payments?q=${enc(B.email)}`)).json.total >= 1);
  ok("by name, any case", (await get(`payments?q=${enc("SUB BILL-B")}`)).json.items.some((i) => i.user.id === B.id));
  ok("surrounding spaces are ignored", (await get(`payments?q=${enc(`  ${payA.ref}  `)}`)).json.total === 1);
  ok("spaces only is the same as no search", (await get(`payments?q=${enc("   ")}`)).json.total === (await get("payments")).json.total);
  ok("a purged person is found as 'Deleted user'", (await get(`payments?q=${enc("Deleted user")}&pageSize=100`)).json.items.some((i) => i.id === goneRow.id));
  // % and _ are LIKE wildcards. They must be searched as the plain characters they are.
  ok("q=%  matches nothing (it is not a wildcard)", (await get(`payments?q=${enc("%")}`)).json.total === 0);
  ok("q=nh-bill-%  matches nothing", (await get(`payments?q=${enc("nh-bill-%")}`)).json.total === 0);
  {
    // Other test suites may leave their own rows behind, so don't assume how many rows have an underscore:
    // every row returned must really contain one, our row must be among them, and it must not be "everything".
    const r = await get(`payments?q=${enc("_")}&pageSize=100`);
    const hasUnderscore = (i) => [i.reference, i.paystackTransactionId, i.user.name, i.user.email].some((v) => typeof v === "string" && v.includes("_"));
    ok("q=_  returns only rows that really contain an underscore", r.json.items.length > 0 && r.json.items.every(hasUnderscore));
    ok("q=_  finds the person whose e-mail has one, and is not everything", r.json.items.some((i) => i.id === underRow.id) && r.json.total < (await get("payments")).json.total);
  }
  ok("q=\\  matches nothing", (await get(`payments?q=${enc("\\")}`)).json.total === 0);
  ok("a literal underscore inside text still matches", (await get(`payments?q=${enc("under_score")}`)).json.items.some((i) => i.id === underRow.id));
  ok("...and an underscore does not stand in for another character", (await get(`payments?q=${enc("under-score")}`)).json.total === 0 && (await get(`payments?q=${enc("underXscore")}`)).json.total === 0);
}

section("6. Payments: bad input is a 400, never a 500");
{
  const bad = {
    "page=0": "payments?page=0",
    "page=-1": "payments?page=-1",
    "page=abc": "payments?page=abc",
    "page=1.5": "payments?page=1.5",
    "page=1000001 (would overflow the offset)": "payments?page=1000001",
    "page=99999999999999999999": "payments?page=99999999999999999999",
    "pageSize=0": "payments?pageSize=0",
    "pageSize=101 (over the maximum)": "payments?pageSize=101",
    "pageSize=abc": "payments?pageSize=abc",
    "status=bogus": "payments?status=bogus",
    "status=CONFIRMED (case matters)": "payments?status=CONFIRMED",
    "intent=bogus": "payments?intent=bogus",
    "plan=Bad-Key": "payments?plan=Bad-Key",
    "plan=a b": `payments?plan=${enc("a b")}`,
    "a repeated parameter": "payments?status=confirmed&status=failed",
    "a repeated q": "payments?q=a&q=b",
    "q over 100 characters": `payments?q=${"x".repeat(101)}`,
    "from=nonsense": "payments?from=nonsense",
    "from=2026-02-30 (not a day)": "payments?from=2026-02-30",
    "to=2026-13-01": "payments?to=2026-13-01",
    "from after to": "payments?from=2026-02-01&to=2026-01-01",
  };
  for (const [name, path] of Object.entries(bad)) {
    const r = await call("GET", `/admin/billing/${path}`, { token: adminTok });
    ok(`400: ${name}`, r.status === 400 && Array.isArray(r.json?.errors) && r.json.errors.length > 0, `${r.status}`);
  }
  ok("a q of exactly 100 characters is accepted", (await get(`payments?q=${"x".repeat(100)}`)).status === 200);
}

// ---------------------------------------------------------------------------------------------------------------------
section("7. Subscriptions");
{
  const r = await get(`subscriptions?q=${enc(A.email)}`);
  const s = r.json.items[0];
  ok("A's subscription: exactly the whitelisted keys", r.json.total === 1 && keys(s) === "amountPaidKobo,cancelRequestedAt,cancelledAt,contractStartedAt,createdAt,currentPeriodEnd,currentPeriodStart,id,lastPayment,plan,planLabel,scheduledPlan,status,storedStatus,user");
  ok("values: active, monthly, kobo, the person", s.status === "active" && s.storedStatus === "active" && s.plan === "monthly" && s.planLabel === "Monthly" && s.amountPaidKobo === 500000 && s.user.email === A.email && s.user.deleted === false);
  ok("the last payment is named by OUR reference and the Paystack id", s.lastPayment && s.lastPayment.reference === payA.ref && /^\d+$/.test(s.lastPayment.paystackTransactionId) && keys(s.lastPayment) === "paystackTransactionId,reference");
  ok("search by the last payment's reference", (await get(`subscriptions?q=${enc(payA.ref)}`)).json.items.some((i) => i.id === s.id));

  ok("status=active finds A", (await get(`subscriptions?status=active&q=${enc(A.email)}`)).json.total === 1);
  ok("a plan past its end date is 'expired' even though the stored status says active", await get(`subscriptions?q=${enc(B.email)}`).then((x) => x.json.items[0].status === "expired" && x.json.items[0].storedStatus === storedB));
  ok("status=expired finds B", (await get(`subscriptions?status=expired&q=${enc(B.email)}`)).json.total === 1);
  ok("status=active does NOT find B", (await get(`subscriptions?status=active&q=${enc(B.email)}`)).json.total === 0);
  ok("status=expired also finds a row stored as expired", await get(`subscriptions?status=expired&q=${enc(stale.email)}`).then((x) => x.json.total === 1 && x.json.items[0].storedStatus === "expired"));
  ok("a cancelled one", await get(`subscriptions?status=cancelled&q=${enc(C.email)}`).then((x) => x.json.total === 1 && x.json.items[0].status === "cancelled" && Boolean(x.json.items[0].cancelledAt)));
  ok("status=cancelled does not find A", (await get(`subscriptions?status=cancelled&q=${enc(A.email)}`)).json.total === 0);
  ok("plan=monthly and plan=annual", (await get(`subscriptions?plan=monthly&q=${enc(A.email)}`)).json.total === 1 && (await get(`subscriptions?plan=annual&q=${enc(A.email)}`)).json.total === 0);
  const all = await get("subscriptions?pageSize=2");
  ok("paging works here too", all.json.items.length <= 2 && all.json.total >= 4 && all.json.totalPages === Math.ceil(all.json.total / 2));
  ok("q=%  matches nothing", (await get(`subscriptions?q=${enc("%")}`)).json.total === 0);
  ok("an admin comp (no subscription row) is not listed", (await get(`subscriptions?q=${enc(D.email)}`)).json.total === 0);
  for (const path of ["status=bogus", "status=a&status=b", "plan=Bad-Key", "page=0", "pageSize=101"]) {
    ok(`400: subscriptions?${path}`, (await call("GET", `/admin/billing/subscriptions?${path}`, { token: adminTok })).status === 400);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
section("8. Refunds");
{
  const r = await get(`refunds?q=${enc(A.email)}&pageSize=100`);
  const failed = r.json.items.find((i) => i.id === rfFailed.id);
  ok("refund keys are exactly the whitelist", keys(failed) === "amountKobo,attempts,canRetry,chargedKobo,createdAt,daysCharged,expectedAt,failureReason,feeKobo,id,payment,paystackRefundId,processedAt,reason,status,user");
  ok("payment keys are exactly the whitelist", keys(failed.payment) === "amountKobo,currency,paystackTransactionId,reference");
  ok("values of a failed refund", failed.status === "failed" && failed.amountKobo === 100000 && failed.reason === "cancellation" && failed.failureReason === "Paystack said no" && failed.attempts === 2 && failed.daysCharged === 1 && failed.chargedKobo === 16667 && failed.feeKobo === 50000);
  ok("its payment: our reference, the Paystack transaction id, the amount paid", failed.payment.reference === `nh-refpay-${stamp}-1` && failed.payment.paystackTransactionId === txOf(1) && failed.payment.amountKobo === 500000 && failed.payment.currency === "NGN");
  ok("canRetry is true only for a failed refund", r.json.items.every((i) => i.canRetry === (i.status === "failed")) && failed.canRetry === true);
  const done2 = r.json.items.find((i) => i.id === rfDone.id);
  ok("a processed refund: Paystack's refund id and the processed time", done2.status === "processed" && done2.paystackRefundId === `rf-${stamp}-2` && Boolean(done2.processedAt) && done2.canRetry === false);
  ok("a pending refund: the expected date", Boolean(r.json.items.find((i) => i.id === rfPending.id).expectedAt));

  ok("status=failed", await get(`refunds?q=${enc(A.email)}&status=failed`).then((x) => x.json.items.every((i) => i.status === "failed") && x.json.items.some((i) => i.id === rfFailed.id)));
  ok("status=processed", (await get(`refunds?q=${enc(A.email)}&status=processed`)).json.items.map((i) => i.id).join() === rfDone.id);
  ok("status=pending", (await get(`refunds?q=${enc(A.email)}&status=pending`)).json.items.map((i) => i.id).join() === rfPending.id);
  ok("reason=stale_addon (a reason the schema comment does not list)", (await get(`refunds?reason=stale_addon&q=${enc(A.email)}`)).json.items.map((i) => i.id).join() === rfPending.id);
  ok("reason=stale_upgrade", (await get(`refunds?reason=stale_upgrade&q=${enc(A.email)}`)).json.items.map((i) => i.id).join() === rfDone.id);
  ok("an unknown but well-formed reason is just empty", await get("refunds?reason=nosuchreason").then((x) => x.status === 200 && x.json.total === 0));
  ok("search by Paystack's refund id", (await get(`refunds?q=${enc(`rf-${stamp}-2`)}`)).json.items.map((i) => i.id).join() === rfDone.id);
  ok("search by the payment's reference", (await get(`refunds?q=${enc(`nh-refpay-${stamp}-3`)}`)).json.items.map((i) => i.id).join() === rfPending.id);
  ok("search by the payment's Paystack transaction id", (await get(`refunds?q=${txOf(2)}`)).json.items.map((i) => i.id).join() === rfDone.id);
  ok("q=%  matches nothing", (await get(`refunds?q=${enc("%")}`)).json.total === 0);

  const realRefund = await prisma.refund.findFirst({ where: { userId: C.id } });
  const viaApi = (await get(`refunds?q=${enc(C.email)}`)).json.items[0];
  ok("the refund the real cancellation created is listed, with the same kobo", Boolean(realRefund) && viaApi?.id === realRefund.id && viaApi.amountKobo === realRefund.amountKobo && viaApi.reason === "cancellation");
  for (const path of ["status=bogus", "status=a&status=b", "reason=Bad_Reason", "reason=a%20b", "page=0", "pageSize=101"]) {
    ok(`400: refunds?${path}`, (await call("GET", `/admin/billing/refunds?${path}`, { token: adminTok })).status === 400);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
section("9. No secrets, no raw data anywhere");
ok("every response so far was scanned (a lot of text)", everything.length > 5000, String(everything.length));
ok("the Paystack secret key never appears", !everything.includes(SECRET));
for (const word of ["sk_test", "sk_live", "pk_test", "pk_live", "passwordHash", "$2b$", "x-paystack-signature", "authorization_url", "access_code", "cvv", "refreshToken", "deleted.invalid"]) {
  ok(`the text "${word}" never appears`, !everything.includes(word));
}

section("10. Reading changed nothing");
{
  // The user rows/subscriptions must come back exactly as they were, including the stale 'active' status of B's expired plan.
  const after = await snapshot();
  ok("payments, subscriptions, refunds, roles, audit log and users are byte-for-byte unchanged", after === before);
  ok("B's expired plan was NOT written back as expired by being listed", (await subOf(B.id)).status === storedB);
  ok("no audit entry was written for reading billing data", (await prisma.auditLogEntry.count({ where: { action: { contains: "illing" } } })) === 0);
}

await done();
