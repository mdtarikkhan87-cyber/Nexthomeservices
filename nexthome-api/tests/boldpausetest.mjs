// Bold pause (client, 2026-12-31): Bold time only runs while the ad is visible. Every way an ad can be
// hidden pauses it; showing the ad again resumes it with exactly the time that was left.
// LOCAL ONLY (API :4001, nexthome_deltest).
import fs from "node:fs";
import { call, prisma, ok, done, section, signed, chargeSuccess, newLandlord, compLandlord, pay, addListing, login, require, API_DIR, DAY, HOUR } from "./subhelpers.mjs";

const R = require(API_DIR + "/src/lib/ad-rules.js");
const API_LOG = process.env.TEST_API_LOG ?? import.meta.dirname + "/.tmp/deltest-api.log";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const row = (id) => prisma.listing.findUnique({ where: { id } });
const patch = (acct, id, body) => call("PATCH", `/listings/${id}`, { token: acct.token, body });
const near = (a, b, tol = 3000) => a != null && b != null && Math.abs(new Date(a).getTime() - new Date(b).getTime()) <= tol;
const visibleNow = (l) => l.status === "live" && l.isPublished && l.availability === "available";
const searchItem = async (id) => (await call("GET", "/listings?limit=50")).json.listings.find((l) => l.id === id);
const mineItem = async (acct, id) => (await call("GET", "/listings/mine", { token: acct.token })).json.find((l) => l.id === id);
let n = 0;
/** A live, visible listing whose Bold period ends `boldMs` from now. Dated 40 days back so it is outside the
 *  28-day listing allowance and a test can create as many as it needs. */
async function boldAd(acct, { boldMs = 10 * DAY, bold = true } = {}) {
  const r = await addListing(acct, ++n);
  if (r.status !== 201) throw new Error(`listing failed ${r.status} ${JSON.stringify(r.json).slice(0, 150)}`);
  await prisma.listing.update({ where: { id: r.json.id }, data: { status: "live", createdAt: new Date(Date.now() - 40 * DAY), boldUntil: bold ? new Date(Date.now() + boldMs) : null } });
  return r.json.id;
}
/** Hidden with Bold time kept: the state a pause leaves behind. */
const setPaused = (id, seconds, hidden) => prisma.listing.update({ where: { id }, data: { status: "live", isPublished: true, availability: "available", ...hidden, boldUntil: null, boldPausedSeconds: seconds } });

const L = await compLandlord(await newLandlord("bp-l"));
const adminTok = await login("admin@demo.test");

// ======================================================================================
section("1. The rule itself (lib/ad-rules.js boldPauseChange)");
{
  const now = new Date("2027-03-01T12:00:00Z");
  const vis = { status: "live", isPublished: true, availability: "available", boldPausedSeconds: null };
  const boldVis = { ...vis, boldUntil: new Date(now.getTime() + 10 * DAY) };
  const p = R.boldPauseChange(boldVis, { ...boldVis, isPublished: false }, now);
  ok("visible Bold ad hidden: the time left is kept (in seconds) and boldUntil is cleared", p && p.boldUntil === null && p.boldPausedSeconds === 10 * 86400, JSON.stringify(p));
  const hidden = { ...vis, isPublished: false, boldUntil: null, boldPausedSeconds: 864000 };
  const q = R.boldPauseChange(hidden, { ...hidden, isPublished: true }, now);
  ok("paused ad shown again: boldUntil = now + the time that was kept, kept time cleared", q && q.boldUntil.getTime() === now.getTime() + 10 * DAY && q.boldPausedSeconds === null);
  ok("each hiding reason pauses: unpublished, rented, sold, back in review, rejected",
    [{ isPublished: false }, { availability: "rented" }, { availability: "sold" }, { status: "pending_review" }, { status: "rejected" }].every((c) => R.boldPauseChange(boldVis, { ...boldVis, ...c }, now)?.boldPausedSeconds === 864000));
  ok("an ad whose Bold already ended is not paused when hidden (nothing left to keep)", R.boldPauseChange({ ...vis, boldUntil: new Date(now.getTime() - 1) }, { ...vis, isPublished: false }, now) === null);
  ok("an ordinary ad: nothing to pause or resume", R.boldPauseChange({ ...vis, boldUntil: null }, { ...vis, isPublished: false }, now) === null);
  ok("a change that keeps it visible leaves Bold alone", R.boldPauseChange(boldVis, { ...boldVis, price: 5 }, now) === null);
  ok("a paused ad that is still hidden after the change stays paused (published again but still rented)",
    R.boldPauseChange({ ...hidden, availability: "rented" }, { ...hidden, availability: "rented", isPublished: true }, now) === null);
  ok("less than a second left still keeps 1 second (never rounded down to nothing)", R.boldPauseChange({ ...vis, boldUntil: new Date(now.getTime() + 200) }, { ...vis, isPublished: false }, now)?.boldPausedSeconds === 1);
}

// ======================================================================================
section("2. Path: owner unpublishes / publishes");
{
  const A = await boldAd(L);
  const until = (await row(A)).boldUntil;
  ok("(setup) the ad is Bold and in search", (await searchItem(A))?.isBold === true);
  const r = await patch(L, A, { isPublished: false });
  let a = await row(A);
  ok("unpublish: 200, Bold time paused with what was left (10 days), boldUntil cleared", r.status === 200 && a.boldUntil === null && Math.abs(a.boldPausedSeconds - 10 * 86400) <= 3, `${r.status} ${a.boldPausedSeconds}`);
  const m = await mineItem(L, A);
  ok("the owner's list says not Bold, and shows the kept time", m.isBold === false && m.boldPausedSeconds === a.boldPausedSeconds);
  ok("the owner's detail view shows the kept time too", (await call("GET", `/listings/${A}`, { token: L.token })).json.boldPausedSeconds === a.boldPausedSeconds);
  const kept = a.boldPausedSeconds;
  const r2 = await patch(L, A, { isPublished: true });
  a = await row(A);
  ok("publish again: Bold resumes from now with exactly the kept time", r2.status === 200 && a.boldPausedSeconds === null && near(a.boldUntil, Date.now() + kept * 1000), `${a.boldUntil?.toISOString()}`);
  ok("…and it is Bold in search again", (await searchItem(A))?.isBold === true);
  ok("the original paid end date is NOT what it resumes to: it moved later by the time hidden", a.boldUntil.getTime() >= until.getTime());
}

// ======================================================================================
section("3. Path: owner marks it rented / available again");
{
  const A = await boldAd(L, { boldMs: 5 * DAY });
  await patch(L, A, { availability: "rented" });
  let a = await row(A);
  ok("marked rented: paused with 5 days kept", a.boldUntil === null && Math.abs(a.boldPausedSeconds - 5 * 86400) <= 3 && a.availability === "rented");
  ok("a rented ad isn't in search, so it isn't Bold anywhere", !(await searchItem(A)) && (await mineItem(L, A)).isBold === false);
  await patch(L, A, { availability: "available" });
  a = await row(A);
  ok("available again: resumed with the 5 days", a.boldPausedSeconds === null && near(a.boldUntil, Date.now() + 5 * DAY));
  // A sale is marked sold, not rented.
  const r = await addListing(L, ++n);
  await prisma.listing.update({ where: { id: r.json.id }, data: { type: "sale", status: "live", createdAt: new Date(Date.now() - 40 * DAY), boldUntil: new Date(Date.now() + 3 * DAY) } });
  await patch(L, r.json.id, { availability: "sold" });
  const s = await row(r.json.id);
  ok("a sale marked sold is paused the same way", s.boldUntil === null && Math.abs(s.boldPausedSeconds - 3 * 86400) <= 3);
  // Unpublished AND rented: both have to be undone before the clock runs again.
  await patch(L, A, { isPublished: false, availability: "rented" });
  const kept = (await row(A)).boldPausedSeconds;
  await patch(L, A, { isPublished: true });
  ok("hidden two ways: publishing alone doesn't resume (still rented)", (await row(A)).boldPausedSeconds === kept && (await row(A)).boldUntil === null);
  await patch(L, A, { availability: "available" });
  ok("…undoing the second one does", (await row(A)).boldPausedSeconds === null && near((await row(A)).boldUntil, Date.now() + kept * 1000));
}

// ======================================================================================
section("4. Path: an edit sends the ad back to review");
{
  const A = await boldAd(L, { boldMs: 7 * DAY });
  const r = await patch(L, A, { price: 1300000 });
  let a = await row(A);
  ok("a content edit on a live Bold ad: back to review AND Bold paused (review time is not charged)", r.status === 200 && a.status === "pending_review" && a.boldUntil === null && Math.abs(a.boldPausedSeconds - 7 * 86400) <= 3, `${a.status} ${a.boldPausedSeconds}`);
  const kept = a.boldPausedSeconds;
  await sleep(1200);
  ok("time in review doesn't count: the kept time hasn't moved", (await row(A)).boldPausedSeconds === kept);
  const ap = await call("PATCH", `/admin/listings/property/${A}/approve`, { token: adminTok });
  a = await row(A);
  ok("approved: live again and Bold resumes with the full kept time", ap.status === 200 && a.status === "live" && a.boldPausedSeconds === null && near(a.boldUntil, Date.now() + kept * 1000));
  // Approved while the owner had also unpublished it: approval alone doesn't resume.
  await patch(L, A, { price: 1400000 });
  await patch(L, A, { isPublished: false });
  await call("PATCH", `/admin/listings/property/${A}/approve`, { token: adminTok });
  a = await row(A);
  ok("approved but unpublished by the owner meanwhile: still paused until they publish it", a.status === "live" && a.boldUntil === null && a.boldPausedSeconds > 0);
  await patch(L, A, { isPublished: true });
  ok("…and publishing resumes it", (await row(A)).boldPausedSeconds === null && (await row(A)).boldUntil > new Date());
}

// ======================================================================================
section("5. Path: an admin rejects a live Bold ad");
{
  const A = await boldAd(L, { boldMs: 9 * DAY });
  const rj = await call("PATCH", `/admin/listings/property/${A}/reject`, { token: adminTok });
  let a = await row(A);
  ok("rejected: Bold paused with the 9 days kept (no refund, no expiry)", rj.status === 200 && a.status === "rejected" && a.boldUntil === null && Math.abs(a.boldPausedSeconds - 9 * 86400) <= 3);
  const kept = a.boldPausedSeconds;
  await patch(L, A, { isPublished: true, availability: "available" });
  a = await row(A);
  ok("the owner can't restart it while rejected (it is still hidden)", a.boldPausedSeconds === kept && a.boldUntil === null);
  await call("PATCH", `/admin/listings/property/${A}/approve`, { token: adminTok });
  a = await row(A);
  ok("approved later: resumes with the kept time", a.boldPausedSeconds === null && near(a.boldUntil, Date.now() + kept * 1000));
  const plain = await boldAd(L, { bold: false });
  await call("PATCH", `/admin/listings/property/${plain}/reject`, { token: adminTok });
  ok("rejecting an ordinary ad leaves Bold fields empty", (await row(plain)).boldUntil === null && (await row(plain)).boldPausedSeconds === null);
}

// ======================================================================================
section("6. Path: the owner asks to delete their account");
{
  const D = await compLandlord(await newLandlord("bp-del"));
  const A = await boldAd(D, { boldMs: 6 * DAY });
  const B = await boldAd(D, { bold: false });
  const C = await boldAd(D, { boldMs: 4 * DAY });
  await patch(D, C, { isPublished: false }); // already hidden and paused before the request
  const cKept = (await row(C)).boldPausedSeconds;
  const del = await call("POST", "/auth/delete-account", { token: D.token, body: { password: "password123" } });
  const [a, b, c] = [await row(A), await row(B), await row(C)];
  ok("deletion requested: every listing unpublished and the Bold one paused with its 6 days", del.status === 200 && !a.isPublished && !b.isPublished && a.boldUntil === null && Math.abs(a.boldPausedSeconds - 6 * 86400) <= 3, `${del.status} ${a.boldPausedSeconds}`);
  ok("the ordinary one has nothing kept; the already-paused one keeps exactly what it had", b.boldPausedSeconds === null && c.boldPausedSeconds === cKept && c.boldUntil === null);
  const tok = await login(D.email);
  const cancel = await call("POST", "/auth/cancel-deletion", { token: tok });
  ok("deletion cancelled: the ads stay unpublished, so Bold stays paused", cancel.status === 200 && (await row(A)).boldPausedSeconds === a.boldPausedSeconds && !(await row(A)).isPublished);
  await patch({ token: tok }, A, { isPublished: true });
  ok("the owner publishes it: Bold resumes with the 6 days", (await row(A)).boldPausedSeconds === null && near((await row(A)).boldUntil, Date.now() + a.boldPausedSeconds * 1000));
}

// ======================================================================================
section("7. Many pauses add up to exactly the time paid for; resume after the old date passed");
{
  const A = await boldAd(L, { boldMs: 10 * DAY });
  const original = (await row(A)).boldUntil.getTime();
  let hiddenMin = 0, hiddenMax = 0;
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    await patch(L, A, { isPublished: false });
    const t1 = Date.now();
    await sleep(1500);
    const t2 = Date.now();
    await patch(L, A, { isPublished: true });
    const t3 = Date.now();
    hiddenMin += t2 - t1;
    hiddenMax += t3 - t0;
  }
  const shift = (await row(A)).boldUntil.getTime() - original;
  ok("3 hide/show cycles: the end date moved later by the time hidden, no more (≤ 1 s rounding per pause) and no less",
    shift >= hiddenMin && shift <= hiddenMax + 3000, `shift ${shift} ms, hidden between ${hiddenMin} and ${hiddenMax} ms`);
  // A Bold period that would have ENDED while the ad was hidden.
  const E = await boldAd(L, { boldMs: 2500 });
  const eUntil = (await row(E)).boldUntil.getTime();
  await patch(L, E, { isPublished: false });
  const kept = (await row(E)).boldPausedSeconds;
  await sleep(4000); // the original end date passes while hidden
  ok("(setup) the original end date has passed while it was hidden", Date.now() > eUntil + 1000);
  await patch(L, E, { isPublished: true });
  const e = await row(E);
  ok("shown after the old end date: it still gets the seconds it had left, and is Bold again", kept >= 1 && kept <= 3 && near(e.boldUntil, Date.now() + kept * 1000, 1500) && (await searchItem(E))?.isBold === true, `kept ${kept}`);
  // An ad whose Bold genuinely ran out while visible is not given anything when hidden and shown.
  const X = await boldAd(L, { boldMs: -HOUR });
  await patch(L, X, { isPublished: false });
  await patch(L, X, { isPublished: true });
  ok("Bold that ran out while visible: hiding and showing gives nothing back", (await row(X)).boldPausedSeconds === null && (await row(X)).boldUntil < new Date());
}

// ======================================================================================
section("8. Simultaneous changes (conditional write)");
{
  const A = await boldAd(L);
  const S = 5 * 86400;
  await setPaused(A, S, { isPublished: false });
  const both = await Promise.all([patch(L, A, { isPublished: true }), patch(L, A, { isPublished: true })]);
  let a = await row(A);
  ok("two simultaneous republishes: the kept time is given back once (not twice)", both.every((x) => x.status === 200) && a.boldPausedSeconds === null && near(a.boldUntil, Date.now() + S * 1000));
  let good = 0;
  for (let i = 0; i < 10; i++) {
    await setPaused(A, S, { isPublished: false, availability: "rented" });
    await Promise.all([patch(L, A, { isPublished: true }), patch(L, A, { availability: "available" })]);
    a = await row(A);
    if (visibleNow(a) && a.boldPausedSeconds === null && near(a.boldUntil, Date.now() + S * 1000)) good++;
  }
  ok("publish + mark available at the same moment (10 rounds): every time it ends visible AND resumed, never visible-but-stuck-paused", good === 10, `${good}/10`);
  good = 0;
  for (let i = 0; i < 10; i++) {
    await prisma.listing.update({ where: { id: A }, data: { isPublished: true, availability: "available", boldUntil: new Date(Date.now() + S * 1000), boldPausedSeconds: null } });
    await Promise.all([patch(L, A, { isPublished: false }), patch(L, A, { availability: "rented" })]);
    a = await row(A);
    if (!visibleNow(a) && a.boldUntil === null && Math.abs(a.boldPausedSeconds - S) <= 3) good++;
  }
  ok("unpublish + mark rented at the same moment (10 rounds): paused once with the right time", good === 10, `${good}/10`);
}

// ======================================================================================
section("9. Buying and extending Bold are unchanged; a paused ad can't be bought");
{
  const P = await newLandlord("bp-pay"); await pay(P, "monthly");
  const A = await boldAd(P, { bold: false });
  const buy = async () => {
    const init = await call("POST", "/payments/initialize", { token: P.token, body: { addon: "bold", listingId: A } });
    return { init, confirm: init.status === 201 ? await signed(chargeSuccess(init.json.reference, init.json.amount)) : null };
  };
  await buy();
  let a = await row(A);
  ok("buying Bold on a visible ad: 28 days from now, nothing kept", near(a.boldUntil, Date.now() + 28 * DAY, 60000) && a.boldPausedSeconds === null);
  const first = a.boldUntil.getTime();
  await buy();
  a = await row(A);
  ok("extending while Bold stacks 28 more days on the end date (as before)", a.boldUntil.getTime() === first + 28 * DAY);
  await sleep(500);
  const log = fs.readFileSync(API_LOG, "utf8");
  const mail = log.slice(log.lastIndexOf("Subject: Your Bold Ad is live"));
  ok("the confirmation email says the time runs while the ad is visible and pauses while it's hidden",
    /while it stays visible/.test(mail) && /the Bold time left is paused and starts again when the ad is visible again/.test(mail), mail.slice(0, 200));
  await patch(P, A, { isPublished: false });
  const kept = (await row(A)).boldPausedSeconds;
  ok("hiding the bought ad keeps all 56 days", Math.abs(kept - 56 * 86400) <= 60);
  const init = await call("POST", "/payments/initialize", { token: P.token, body: { addon: "bold", listingId: A } });
  ok("a hidden (paused) ad can't be made Bold: 409 listing_not_live", init.status === 409 && init.json.code === "listing_not_live", JSON.stringify(init.json).slice(0, 120));
  // A payment started while visible that confirms after the ad was hidden: refunded, kept time untouched.
  await patch(P, A, { isPublished: true });
  const late = await call("POST", "/payments/initialize", { token: P.token, body: { addon: "bold", listingId: A } });
  await patch(P, A, { isPublished: false });
  const kept2 = (await row(A)).boldPausedSeconds;
  await signed(chargeSuccess(late.json.reference, late.json.amount));
  const pay2 = await prisma.payment.findUnique({ where: { reference: late.json.reference }, include: { refund: true } });
  ok("a Bold payment that confirms after the ad was hidden is refunded in full; the kept time is untouched",
    pay2.refund?.reason === "stale_addon" && (await row(A)).boldPausedSeconds === kept2 && (await row(A)).boldUntil === null, JSON.stringify(pay2.refund));
}

// ======================================================================================
section("10. Only the owner ever sees the kept time");
{
  const A = await boldAd(L, { boldMs: 3 * DAY });
  const s = await searchItem(A);
  ok("search results carry neither boldUntil nor boldPausedSeconds", s && !("boldUntil" in s) && !("boldPausedSeconds" in s));
  const anon = (await call("GET", `/listings/${A}`)).json;
  const other = (await call("GET", `/listings/${A}`, { token: (await newLandlord("bp-other")).token })).json;
  ok("public and other users' detail views carry neither", !("boldUntil" in anon) && !("boldPausedSeconds" in anon) && !("boldUntil" in other) && !("boldPausedSeconds" in other));
  await patch(L, A, { isPublished: false });
  const own = (await call("GET", `/listings/${A}`, { token: L.token })).json;
  ok("the owner's own detail of the hidden ad: not Bold, with the kept time", own.isBold === false && Math.abs(own.boldPausedSeconds - 3 * 86400) <= 3);
}

await done();
