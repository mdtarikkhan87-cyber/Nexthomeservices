// Phase 2 backend: response rate from real conversation data, exclusion + recovery, the Boosted exemption,
// Bold purchase (add-on payment) incl. stale refunds, ranking in search, and Renew. LOCAL ONLY (API :4001, nexthome_deltest).
import { call, prisma, ok, done, section, signed, chargeSuccess, newLandlord, compLandlord, pay, addListing, overview, subOf, roleOf, ageContract, DAY, HOUR, MIN, BASE } from "./subhelpers.mjs";

const stamp = String(Date.now()).slice(-6);
let tn = 0;
const mkTenant = () => prisma.user.create({ data: { name: `Tenant ${++tn}`, email: `p2-tenant-${stamp}-${tn}@example.com`, passwordHash: "x" } });
const tenants = [];
const tenant = async (i) => (tenants[i] ??= await mkTenant());
const ago = (ms) => new Date(Date.now() - ms);

// A live listing for a landlord (created through the API so the allowance rules apply), with its age set.
async function liveListing(acct, n, { ageMs = 0, extra = {} } = {}) {
  const r = await addListing(acct, n);
  if (r.status !== 201) throw new Error(`listing failed ${r.status} ${JSON.stringify(r.json).slice(0, 150)}`);
  await prisma.listing.update({ where: { id: r.json.id }, data: { status: "live", createdAt: ago(ageMs), ...extra } });
  return r.json.id;
}
// One enquiry, written straight into the tables with exact times: the enquirer's first message `ageMs` ago,
// and (optionally) the landlord's reply `replyAfterMs` after it.
async function enquiry(listingId, landlordId, t, { ageMs, replyAfterMs = null }) {
  const conv = await prisma.conversation.create({ data: { listingId, participantAId: t.id, participantBId: landlordId } });
  const at = Date.now() - ageMs;
  await prisma.message.create({ data: { conversationId: conv.id, senderId: t.id, body: "Is this still available?", createdAt: new Date(at) } });
  if (replyAfterMs !== null) await prisma.message.create({ data: { conversationId: conv.id, senderId: landlordId, body: "Yes it is.", createdAt: new Date(at + replyAfterMs) } });
  return conv.id;
}
const mineRate = async (acct) => (await call("GET", "/listings/mine/response-rate", { token: acct.token })).json;
const searchIds = async (qs = "limit=50") => (await call("GET", `/listings?${qs}`)).json.listings.map((l) => l.id);
const searchTotal = async () => (await call("GET", "/listings?limit=1")).json.pagination.total;
const buyBold = async (acct, listingId) => {
  const init = await call("POST", "/payments/initialize", { token: acct.token, body: { addon: "bold", listingId } });
  if (init.status !== 201) return { init };
  return { init, confirm: await signed(chargeSuccess(init.json.reference, init.json.amount)) };
};
const near = (d, ms, tol = 2 * MIN) => d && Math.abs(new Date(d).getTime() - ms) < tol;

// ======================================================================================
section("1. Response rate is measured from real enquiries and replies");
const A = await newLandlord("rr-a"); await pay(A, "monthly");
const LA = await liveListing(A, 1, { ageMs: 2 * DAY });
const B = await newLandlord("rr-b"); await pay(B, "monthly");
const LB = await liveListing(B, 2, { ageMs: 2 * DAY });
for (let i = 0; i < 4; i++) await enquiry(LA, A.id, await tenant(i), { ageMs: 5 * DAY, replyAfterMs: 2 * HOUR });
await enquiry(LA, A.id, await tenant(4), { ageMs: 5 * DAY });
const ignoredConv = await enquiry(LA, A.id, await tenant(5), { ageMs: 5 * DAY });
await enquiry(LA, A.id, await tenant(6), { ageMs: 10 * HOUR }); // too new to count against anyone
await enquiry(LB, B.id, await tenant(0), { ageMs: 5 * DAY }); // someone else's enquiry
let r = await mineRate(A);
ok("6 counted enquiries, 4 answered → 67%", r.counted === 6 && r.answered === 4 && r.ratePercent === 67, JSON.stringify(r).slice(0, 220));
ok("typical reply time is 2 hours", r.typicalReplyHours === 2);
ok("an enquiry under 48h old that is unanswered is 'waiting', not counted against them", r.waiting === 1);
ok("another advertiser's unanswered enquiry does not touch this record", (await mineRate(B)).counted === 1);
ok("not hidden (67% is well above the line)", r.hidden === false && r.hiddenListingCount === 0);
const pub = (await call("GET", `/listings/${LA}`)).json;
ok("PUBLIC listing detail (logged out) carries the response rate", pub.landlordResponse?.rated === true && pub.landlordResponse.ratePercent === 67 && pub.landlordResponse.typicalReplyHours === 2);
ok("…but not the private detail (waiting count, exact counts of unanswered)", pub.landlordResponse.waiting === undefined && pub.landlordResponse.counted === undefined);
const item = (await call("GET", "/listings?limit=50")).json.listings.find((l) => l.id === LA);
ok("the search card carries it too", item?.landlordResponse?.ratePercent === 67 && item.isBold === false);
ok("a landlord with under 3 counted enquiries shows as not rated yet (B has 1)", (await call("GET", `/listings/${LB}`)).json.landlordResponse.rated === false);
await prisma.user.update({ where: { id: (await tenant(5)).id }, data: { anonymizedAt: new Date() } });
r = await mineRate(A);
ok("a deleted (anonymised) enquirer's enquiry is dropped: 5 counted, 4 answered → 80%", r.counted === 5 && r.answered === 4 && r.ratePercent === 80);
await prisma.message.updateMany({ where: { senderId: (await tenant(0)).id, conversation: { listingId: LA } }, data: { archivedAt: new Date() } });
ok("archiving (hiding) messages does not change the record: metadata only", (await mineRate(A)).answered === 4);
// the real API path: a tenant writes, the landlord replies through the app
const regT = await call("POST", "/auth/register", { body: { name: "Real Tenant", email: `p2-real-${stamp}@example.com`, phone: `+2347${stamp}990`, password: "password123", motherMaidenName: "M", dateOfBirth: "1990-05-17", roles: ["tenant_buyer"] } });
const tt = (await call("POST", "/auth/login", { body: { email: `p2-real-${stamp}@example.com`, password: "password123" } })).json?.accessToken;
const cv = await call("POST", "/conversations", { token: tt, body: { listingId: LA } });
const m1 = await call("POST", `/conversations/${cv.json?.id}/messages`, { token: tt, body: { body: "Hello, is it available?" } });
ok("a real tenant can start an enquiry through the app", regT.status === 201 && (cv.status === 201 || cv.status === 200) && m1.status === 201, `${regT.status} ${cv.status} ${m1.status}`);
const beforeReply = await mineRate(A);
ok("their fresh enquiry is 'waiting' (6th counted not yet)", beforeReply.waiting === 2 && beforeReply.counted === 5);
const m2 = await call("POST", `/conversations/${cv.json.id}/messages`, { token: A.token, body: { body: "Yes, come and see it." } });
const afterReply = await mineRate(A);
ok("the landlord's reply through the app counts at once: 6 counted, 5 answered", m2.status === 201 && afterReply.counted === 6 && afterReply.answered === 5, JSON.stringify([afterReply.counted, afterReply.answered]));
ok("tenants and signed-out users can't read the private summary", (await call("GET", "/listings/mine/response-rate", { token: tt })).status === 403 && (await call("GET", "/listings/mine/response-rate")).status === 401);

// ======================================================================================
section("2. Exclusion from search, and recovery");
const C = await newLandlord("rr-c"); await pay(C, "monthly");
const C1 = await liveListing(C, 1, { ageMs: 2 * DAY });
const C2 = await liveListing(C, 2, { ageMs: 3 * DAY });
ok("before any enquiries both ads are in search", (await searchIds()).includes(C1) && (await searchIds()).includes(C2));
const totalBefore = await searchTotal();
const convs = [];
for (let i = 0; i < 4; i++) convs.push(await enquiry(C1, C.id, await tenant(10 + i), { ageMs: 5 * DAY }));
ok("4 ignored enquiries: NOT hidden (too few to judge)", (await searchIds()).includes(C1) && (await mineRate(C)).hidden === false);
convs.push(await enquiry(C1, C.id, await tenant(14), { ageMs: 5 * DAY }));
r = await mineRate(C);
ok("5 ignored enquiries (0% answered): hidden", r.hidden === true && r.hiddenListingCount === 2 && r.ratePercentExact === 0, JSON.stringify(r).slice(0, 200));
const idsHidden = await searchIds();
ok("BOTH of the advertiser's ads leave search results", !idsHidden.includes(C1) && !idsHidden.includes(C2));
ok("the search total drops by exactly those two", (await searchTotal()) === totalBefore - 2, `${totalBefore} → ${await searchTotal()}`);
ok("a direct link to a hidden ad still works (only search is affected)", (await call("GET", `/listings/${C1}`)).status === 200);
ok("the owner still sees them in their own list", (await call("GET", "/listings/mine", { token: C.token })).json.length === 2);
ok("the private summary explains the rule", r.rules.hideAfterEnquiries === 5 && r.rules.hideBelowPercent === 30 && r.rules.windowDays === 30);
// recovery: reply to two of them through the app → 2/5 = 40%
for (const cid of convs.slice(0, 2)) await call("POST", `/conversations/${cid}/messages`, { token: C.token, body: { body: "Sorry for the delay, yes it is available." } });
r = await mineRate(C);
ok("RECOVERY: replying to 2 of the 5 (40%) un-hides them straight away", r.hidden === false && r.answered === 2 && r.counted === 5);
ok("…and they are back in search", (await searchIds()).includes(C1) && (await searchIds()).includes(C2));
for (let i = 0; i < 3; i++) await enquiry(C1, C.id, await tenant(15 + i), { ageMs: 5 * DAY });
r = await mineRate(C);
ok("3 more ignored (2 of 8 = 25%): hidden again", r.hidden === true && !(await searchIds()).includes(C1));
await prisma.message.updateMany({ where: { conversation: { listingId: C1 } }, data: { createdAt: ago(31 * DAY) } });
ok("RECOVERY BY TIME: once the ignored enquiries are older than 30 days they stop counting", (await mineRate(C)).hidden === false && (await searchIds()).includes(C1));

// ======================================================================================
section("3. Bold Ads: buying one (add-on payment)");
// No free tier: the only way to hold an ad without a plan is a paid plan that has since run out.
const F = await newLandlord("bold-free"); await pay(F, "monthly");
const F1 = await liveListing(F, 1);
await ageContract(F.id, 31 * DAY);
let res = await call("POST", "/payments/initialize", { token: F.token, body: { addon: "bold", listingId: F1 } });
ok("an account without a paid plan can't buy Bold (4.3)", res.status === 409 && res.json.code === "needs_paid_plan", JSON.stringify(res.json));
ok("…and the overview says so", (await overview(F)).addons.bold.available === false);
const P = await newLandlord("bold-p"); await pay(P, "monthly");
const P1 = await liveListing(P, 1, { ageMs: 3 * DAY });
const P2r = await addListing(P, 2); const P2 = P2r.json.id; // stays pending_review
const subBefore = await subOf(P.id); const roleBefore = await roleOf(P.id);
ok("the overview offers Bold at the placeholder price", (await overview(P)).addons.bold.available === true && (await overview(P)).addons.bold.amountKobo === 100000 && (await overview(P)).addons.bold.periodDays === 28);
res = await call("POST", "/payments/initialize", { token: P.token, body: { addon: "bold", listingId: "nope" } });
ok("unknown listing refused", res.status === 409 && res.json.code === "listing_not_found");
res = await call("POST", "/payments/initialize", { token: P.token, body: { addon: "bold", listingId: F1 } });
ok("someone else's listing refused (and looks like it doesn't exist)", res.status === 409 && res.json.code === "listing_not_found");
res = await call("POST", "/payments/initialize", { token: P.token, body: { addon: "bold", listingId: P2 } });
ok("an ad still in review can't be made Bold", res.status === 409 && res.json.code === "listing_not_live");
ok("a plan and an add-on in one payment is refused", (await call("POST", "/payments/initialize", { token: P.token, body: { addon: "bold", plan: "monthly", listingId: P1 } })).status === 400);
ok("an add-on without a listing is refused", (await call("POST", "/payments/initialize", { token: P.token, body: { addon: "bold" } })).status === 400);
ok("an unknown add-on is refused", (await call("POST", "/payments/initialize", { token: P.token, body: { addon: "gold", listingId: P1 } })).status === 400);
const init = await call("POST", "/payments/initialize", { token: P.token, body: { addon: "bold", listingId: P1 } });
ok("a valid Bold checkout starts: Paystack link, ₦1,000, tied to the listing", init.status === 201 && /^https:\/\/checkout\.paystack\.com\//.test(init.json.authorizationUrl) && init.json.amount === 100000 && init.json.intent === "addon" && init.json.listingId === P1 && init.json.plan === "bold", JSON.stringify({ ...init.json, accessCode: "…", authorizationUrl: init.json.authorizationUrl?.slice(0, 32) }));
let lst = await prisma.listing.findUnique({ where: { id: P1 } });
ok("nothing is applied before payment", lst.boldUntil === null);
const st = await call("GET", `/payments/${init.json.reference}`, { token: P.token });
ok("the payment status is 'pending' and names the listing", st.status === 200 && st.json.status === "pending" && st.json.listingId === P1 && st.json.refund === null);
ok("another user can't look it up", (await call("GET", `/payments/${init.json.reference}`, { token: F.token })).status === 404);
const bad = await signed(chargeSuccess(init.json.reference, init.json.amount + 100));
lst = await prisma.listing.findUnique({ where: { id: P1 } });
ok("a 'success' for the wrong amount is NOT applied", lst.boldUntil === null && (await prisma.payment.findUnique({ where: { reference: init.json.reference } })).failureReason === "amount_mismatch", `webhook ${bad.status}`);
const b1 = await buyBold(P, P1);
lst = await prisma.listing.findUnique({ where: { id: P1 } });
ok("paid and confirmed: the ad is Bold for 28 days", b1.confirm.status === 200 && near(lst.boldUntil, Date.now() + 28 * DAY), String(lst.boldUntil));
const first = lst.boldUntil;
await signed(chargeSuccess(b1.init.json.reference, b1.init.json.amount));
ok("the same webhook delivered again changes nothing", (await prisma.listing.findUnique({ where: { id: P1 } })).boldUntil.getTime() === first.getTime());
const subAfter = await subOf(P.id); const roleAfter = await roleOf(P.id);
ok("the SUBSCRIPTION is untouched by an add-on (plan, period, amount, last payment, role expiry)", subAfter.plan === subBefore.plan && subAfter.currentPeriodEnd.getTime() === subBefore.currentPeriodEnd.getTime() && subAfter.amountPaidKobo === subBefore.amountPaidKobo && subAfter.lastPaymentId === subBefore.lastPaymentId && roleAfter.subscriptionExpiresAt.getTime() === roleBefore.subscriptionExpiresAt.getTime());
ok("the payment status now reads confirmed, no refund", (await call("GET", `/payments/${b1.init.json.reference}`, { token: P.token })).json.status === "confirmed");
const detail = (await call("GET", `/listings/${P1}`)).json;
ok("the public sees isBold but not when it ends", detail.isBold === true && detail.boldUntil === undefined);
const mine = (await call("GET", "/listings/mine", { token: P.token })).json.find((l) => l.id === P1);
ok("the owner sees when it ends, and the next Renew time", near(mine.boldUntil, first.getTime(), 1000) && mine.isBold === true && mine.nextRenewAt);
const sItem = (await call("GET", "/listings?limit=50")).json.listings.find((l) => l.id === P1);
ok("search lists it as Bold without the end date", sItem.isBold === true && sItem.boldUntil === undefined);
const b2 = await buyBold(P, P1);
ok("buying again while Bold stacks another 28 days on the end", near((await prisma.listing.findUnique({ where: { id: P1 } })).boldUntil, first.getTime() + 28 * DAY), b2.confirm.status + "");
// stale purchases are refunded, not silently lost
const P3 = await liveListing(P, 3);
const s1 = await call("POST", "/payments/initialize", { token: P.token, body: { addon: "bold", listingId: P3 } });
await prisma.listing.delete({ where: { id: P3 } });
await signed(chargeSuccess(s1.json.reference, s1.json.amount));
let refund = await prisma.refund.findFirst({ where: { payment: { reference: s1.json.reference } } });
ok("paid for an ad that was deleted meanwhile: refunded in full, reason stale_addon", refund && refund.amountKobo === 100000 && refund.reason === "stale_addon", JSON.stringify(refund && [refund.status, refund.reason, refund.amountKobo]));
const sg = await call("GET", `/payments/${s1.json.reference}`, { token: P.token });
ok("…and the status page says it was refunded, not applied", sg.json.status === "confirmed" && sg.json.refund?.reason === "stale_addon");
const s2 = await call("POST", "/payments/initialize", { token: P.token, body: { addon: "bold", listingId: P1 } });
const endBefore = (await prisma.listing.findUnique({ where: { id: P1 } })).boldUntil;
await prisma.userRole.update({ where: { id: roleBefore.id }, data: { subscriptionState: "inactive", subscriptionExpiresAt: null } });
await signed(chargeSuccess(s2.json.reference, s2.json.amount));
refund = await prisma.refund.findFirst({ where: { payment: { reference: s2.json.reference } } });
ok("paid after the plan ended meanwhile: refunded, and the ad is not made Bold", refund?.reason === "stale_addon" && (await prisma.listing.findUnique({ where: { id: P1 } })).boldUntil.getTime() === endBefore.getTime());
await prisma.userRole.update({ where: { id: roleBefore.id }, data: { subscriptionState: "active", subscriptionExpiresAt: roleBefore.subscriptionExpiresAt } });

// ======================================================================================
section("4. The Boosted exemption: a Bold ad is not excluded while it is Bold");
const D = await newLandlord("boost-d"); await pay(D, "monthly");
const D1 = await liveListing(D, 1, { ageMs: 2 * DAY });
const D2 = await liveListing(D, 2, { ageMs: 3 * DAY });
for (let i = 0; i < 6; i++) await enquiry(D1, D.id, await tenant(20 + i), { ageMs: 5 * DAY });
r = await mineRate(D);
ok("6 ignored enquiries: both ads hidden", r.hidden === true && r.hiddenListingCount === 2 && !(await searchIds()).includes(D1));
await buyBold(D, D1);
const ids = await searchIds();
ok("make D1 Bold → D1 is back in search, D2 (ordinary) stays hidden", ids.includes(D1) && !ids.includes(D2));
r = await mineRate(D);
ok("the owner is told: 1 hidden, 1 exempt while Bold", r.hidden === true && r.hiddenListingCount === 1 && r.exemptListingCount === 1, JSON.stringify([r.hiddenListingCount, r.exemptListingCount]));
await prisma.listing.update({ where: { id: D1 }, data: { boldUntil: ago(1000) } });
ok("when the Bold period ends the exemption ends with it", !(await searchIds()).includes(D1) && (await mineRate(D)).hiddenListingCount === 2);

// ======================================================================================
section("5. Ranking: Bold first, then recency × response rate");
const G = await newLandlord("rank-g"); await pay(G, "monthly");
const M = await newLandlord("rank-m"); await pay(M, "monthly");
const N = await newLandlord("rank-n"); await pay(N, "monthly");
const G1 = await liveListing(G, 1, { ageMs: HOUR });
const G2 = await liveListing(G, 2, { ageMs: 20 * DAY });
const G3 = await liveListing(G, 3, { ageMs: 10 * DAY });
const M1 = await liveListing(M, 1, { ageMs: HOUR });
const M2 = await liveListing(M, 2, { ageMs: 20 * DAY });
const N1 = await liveListing(N, 1, { ageMs: 30 * DAY });
for (let i = 0; i < 6; i++) await enquiry(G1, G.id, await tenant(30 + i), { ageMs: 6 * DAY, replyAfterMs: HOUR }); // 6/6
for (let i = 0; i < 6; i++) await enquiry(M1, M.id, await tenant(30 + i), { ageMs: 6 * DAY, replyAfterMs: i < 3 ? HOUR : null }); // 3/6
await buyBold(G, G2); await buyBold(M, M2);
const mine5 = [G2, M2, G1, M1, G3, N1];
const order = (await searchIds()).filter((id) => mine5.includes(id));
ok("order: Bold (best record first), then ordinary by recency × response", order.join() === mine5.join(), `got ${order.map((id) => mine5.indexOf(id)).join(",")} expected 0,1,2,3,4,5`);
ok("RESPONSE RANKING WORKS INSIDE THE BOLD GROUP, independent of Bold: G2 (100%) above M2 (50%) at equal age", order.indexOf(G2) < order.indexOf(M2));
ok("a Bold ad 20 days old is above a brand-new ordinary ad with a perfect record", order.indexOf(M2) < order.indexOf(G1));
ok("at equal age the better responder ranks above the worse (G1 over M1)", order.indexOf(G1) < order.indexOf(M1));
const full = await searchIds("limit=50");
const paged = [];
for (let p = 1; p <= 10; p++) { const part = await searchIds(`limit=3&page=${p}`); if (!part.length) break; paged.push(...part); }
ok("paging through 3 at a time gives exactly the same order as one big page", paged.join() === full.join(), `${paged.length} vs ${full.length}`);
ok("search filters still apply with ranking (price above everything → none)", (await call("GET", "/listings?minPrice=999999999")).json.listings.length === 0);
const pg = (await call("GET", "/listings?limit=2&page=2")).json.pagination;
ok("pagination numbers are consistent with the ranked total", pg.total === full.length && pg.totalPages === Math.ceil(full.length / 2), JSON.stringify(pg));

// ======================================================================================
section("6. Renew: bumps the ranking, never resets 'Posted X days ago'");
const R = await compLandlord(await newLandlord("renew-r"));
const R1 = await liveListing(R, 1, { ageMs: 3 * DAY });
const Q = await newLandlord("renew-q"); await pay(Q, "monthly");
const Q1 = await liveListing(Q, 1, { ageMs: 1 * DAY });
const pos = async (id) => (await searchIds()).indexOf(id);
ok("before Renew the 1-day-old ad ranks above the 3-day-old one", (await pos(Q1)) < (await pos(R1)));
const createdBefore = (await prisma.listing.findUnique({ where: { id: R1 } })).createdAt;
const allowBefore = JSON.stringify((await overview(R)).allowance);
res = await call("POST", `/listings/${R1}/renew`, { token: R.token });
ok("a COMPED landlord (admin comp: active, no end date, no payment) can Renew, free", res.status === 200 && res.json.id === R1 && (await roleOf(R.id)).subscriptionState === "active" && (await roleOf(R.id)).subscriptionExpiresAt === null && (await prisma.payment.count({ where: { userId: R.id } })) === 0, `${res.status} ${JSON.stringify(res.json).slice(0, 120)}`);
const after = await prisma.listing.findUnique({ where: { id: R1 } });
ok("createdAt is EXACTLY unchanged, so 'Posted 3 days ago' is unchanged and it is not 'New Today'", after.createdAt.getTime() === createdBefore.getTime() && res.json.createdAt === createdBefore.toISOString());
ok("renewedAt is now", near(after.renewedAt, Date.now()));
ok("after Renew it ranks above the 1-day-old ad", (await pos(R1)) < (await pos(Q1)));
const sr = (await call("GET", "/listings?limit=50")).json.listings.find((l) => l.id === R1);
ok("search reports the real createdAt and the renewedAt separately", sr.createdAt === createdBefore.toISOString() && sr.renewedAt && sr.isBold === false);
ok("public detail keeps the original createdAt", (await call("GET", `/listings/${R1}`)).json.createdAt === createdBefore.toISOString());
ok("Renew uses no listing slot and doesn't touch the allowance", JSON.stringify((await overview(R)).allowance) === allowBefore);
res = await call("POST", `/listings/${R1}/renew`, { token: R.token });
ok("a second Renew straight away is refused with when it is next allowed", res.status === 429 && res.json.code === "RENEW_COOLDOWN" && near(res.json.nextRenewAt, Date.now() + 24 * HOUR), JSON.stringify(res.json).slice(0, 160));
ok("the owner's list shows nextRenewAt", (await call("GET", "/listings/mine", { token: R.token })).json[0].nextRenewAt);
await prisma.listing.update({ where: { id: R1 }, data: { renewedAt: ago(25 * HOUR) } });
res = await call("POST", `/listings/${R1}/renew`, { token: R.token });
ok("after the 24h cooldown it can be renewed again", res.status === 200);
await prisma.listing.update({ where: { id: R1 }, data: { renewedAt: ago(25 * HOUR) } });
const both = await Promise.all([call("POST", `/listings/${R1}/renew`, { token: R.token }), call("POST", `/listings/${R1}/renew`, { token: R.token })]);
ok("two simultaneous Renews: exactly one wins", both.map((x) => x.status).sort().join() === "200,429", both.map((x) => x.status).join());
const W = await compLandlord(await newLandlord("renew-w"));
const W1 = await liveListing(W, 1, { ageMs: 2 * HOUR });
ok("a brand-new ad can't be renewed within 24h of posting", (await call("POST", `/listings/${W1}/renew`, { token: W.token })).status === 429);
ok("someone else's ad: 403", (await call("POST", `/listings/${R1}/renew`, { token: Q.token })).status === 403);
ok("signed out: 401", (await call("POST", `/listings/${R1}/renew`)).status === 401);
ok("a tenant account: 403", (await call("POST", `/listings/${R1}/renew`, { token: tt })).status === 403);
// Renew needs an active plan, the same gate as posting. F's paid plan ran out in section 3; its ad is
// aged past the cooldown so the plan is the only thing that can stop it.
await prisma.listing.update({ where: { id: F1 }, data: { createdAt: ago(3 * DAY), renewedAt: null } });
const lapsedRenew = await call("POST", `/listings/${F1}/renew`, { token: F.token });
ok("a landlord whose plan has ENDED can't Renew: 403 PLAN_REQUIRED with the allowance (same shape as posting)", lapsedRenew.status === 403 && lapsedRenew.json.code === "PLAN_REQUIRED" && lapsedRenew.json.allowance?.slots === 0 && /active plan/.test(lapsedRenew.json.message), `${lapsedRenew.status} ${JSON.stringify(lapsedRenew.json).slice(0, 160)}`);
ok("…and the ad did not move (renewedAt still empty)", (await prisma.listing.findUnique({ where: { id: F1 } })).renewedAt === null);
await pay(F, "monthly");
ok("once the plan is renewed (paid again), the same ad can be renewed", (await call("POST", `/listings/${F1}/renew`, { token: F.token })).status === 200);
ok("unknown listing: 404", (await call("POST", `/listings/nope/renew`, { token: R.token })).status === 404);
const Qp = await addListing(Q, 2); // Q is on a paid plan, so a second ad is allowed
const Qpend = Qp.status === 201 ? Qp.json.id : null;
ok("(setup) a second ad was accepted into review", Boolean(Qpend), String(Qp.status));
if (Qpend) ok("an ad still in review can't be renewed", (await call("POST", `/listings/${Qpend}/renew`, { token: Q.token })).status === 409);
await prisma.listing.update({ where: { id: Q1 }, data: { isPublished: false, renewedAt: null, createdAt: ago(3 * DAY) } });
ok("an unpublished ad can't be renewed", (await call("POST", `/listings/${Q1}/renew`, { token: Q.token })).status === 409);
await prisma.listing.update({ where: { id: Q1 }, data: { isPublished: true, availability: "rented" } });
ok("a rented ad can't be renewed", (await call("POST", `/listings/${Q1}/renew`, { token: Q.token })).status === 409);
const U = await call("POST", "/auth/register", { body: { name: "Unverified", email: `p2-unv-${stamp}@example.com`, phone: `+2347${stamp}991`, password: "password123", motherMaidenName: "M", dateOfBirth: "1990-05-17", roles: ["landlord"] } });
const ut = (await call("POST", "/auth/login", { body: { email: `p2-unv-${stamp}@example.com`, password: "password123" } })).json?.accessToken;
ok("an unverified landlord can't renew anything (403)", U.status === 201 && (await call("POST", `/listings/${R1}/renew`, { token: ut })).status === 403);

// ======================================================================================
section("7. Bold lifecycle (client, 2026-12-31): Bold for the period paid, then basic automatically");
// G2 (20 days old) and M2 were made Bold in section 5. Move G2's paid period to end a few seconds
// from now, then let the clock run out. Nothing is run in between: no script, no admin action.
const BOLD_LEFT_MS = 5000;
const g2End = new Date(Date.now() + BOLD_LEFT_MS);
await prisma.listing.update({ where: { id: G2 }, data: { boldUntil: g2End } });
const pick = async (ids) => (await searchIds()).filter((id) => ids.includes(id));
const searchItem = async (id) => (await call("GET", "/listings?limit=50")).json.listings.find((l) => l.id === id);
const mineItem = async (acct, id) => (await call("GET", "/listings/mine", { token: acct.token })).json.find((l) => l.id === id);
const lifeIds = [M2, G2, G1, M1, G3, N1];
let o7 = await pick(lifeIds);
ok("while paid: G2 ranks in the Bold group, above a 1-hour-old ordinary ad", o7.indexOf(G2) < o7.indexOf(G1) && o7.indexOf(G2) <= 1, o7.map((id) => lifeIds.indexOf(id)).join());
ok("while paid: search, public detail and the owner's list all say Bold", (await searchItem(G2)).isBold === true && (await call("GET", `/listings/${G2}`)).json.isBold === true && (await mineItem(G, G2)).isBold === true);
const waitMs = g2End.getTime() - Date.now() + 300;
ok("(setup) the checks above ran before the Bold period ended", waitMs > 0, String(waitMs));
await new Promise((r) => setTimeout(r, Math.max(0, waitMs)));
o7 = await pick(lifeIds);
ok("the instant it ends: G2 drops out of the Bold group to its basic place by age (below G1, M1 and the 10-day-old G3, above the 30-day-old N1)",
  o7.join() === [M2, G1, M1, G3, G2, N1].join(), o7.map((id) => lifeIds.indexOf(id)).join());
ok("…and search, public detail and the owner's list all say basic (not Bold) on the very next request", (await searchItem(G2)).isBold === false && (await call("GET", `/listings/${G2}`)).json.isBold === false && (await mineItem(G, G2)).isBold === false);
const g2Row = await prisma.listing.findUnique({ where: { id: G2 } });
ok("nothing rewrote the record to make that happen (boldUntil unchanged, renewedAt still empty, ad still live)", g2Row.boldUntil.getTime() === g2End.getTime() && g2Row.renewedAt === null && g2Row.status === "live");
// The Bold period is its own paid period: it is not cut short if the landlord's plan ends first.
await ageContract(M.id, 31 * DAY);
await overview(M); // settles M's lapsed plan
ok("(setup) M's plan has ended", (await roleOf(M.id)).subscriptionState === "inactive", (await roleOf(M.id)).subscriptionState);
o7 = await pick(lifeIds);
ok("a Bold ad stays Bold (and on top) for the period paid for, even after the landlord's plan ends", o7[0] === M2 && (await searchItem(M2)).isBold === true, o7.map((id) => lifeIds.indexOf(id)).join());
// Renew is a different thing: it bumps the ad by recency, and does NOT make it Bold again.
res = await call("POST", `/listings/${G2}/renew`, { token: G.token });
o7 = await pick(lifeIds);
ok("Renewing the expired ad bumps it to the top of the BASIC group but does not make it Bold again", res.status === 200 && (await searchItem(G2)).isBold === false && o7.join() === [M2, G2, G1, M1, G3, N1].join() && (await prisma.listing.findUnique({ where: { id: G2 } })).boldUntil.getTime() === g2End.getTime(), `${res.status} ${o7.map((id) => lifeIds.indexOf(id)).join()}`);

await done();
