// Pure-function tests for lib/ad-rules.js: response rate, exclusion + recovery, ranking, Bold/Boosted, Renew.
import { createRequire } from "node:module";
import fs from "node:fs";
import Module from "node:module";
const API = (import.meta.dirname + "/..");
const require = createRequire(API + "/package.json");
const R = require(API + "/src/lib/ad-rules.js");
let pass = 0, fail = 0;
const ok = (n, c, d = "") => { c ? pass++ : fail++; console.log(`${c ? "PASS" : "FAIL"}  ${n}${d ? "  — " + d : ""}`); };
const H = 36e5, D = 864e5, now = new Date("2027-03-01T12:00:00Z");
const ago = (ms) => new Date(now.getTime() - ms);
const enq = (age, replyAfter = null) => ({ receivedAt: ago(age), repliedAt: replyAfter === null ? null : new Date(now.getTime() - age + replyAfter) });

console.log("\n=== Enquiry counting ===");
let s = R.summariseEnquiries([enq(47 * H + 59 * 6e4)], now);
ok("unanswered 47h59m old: still waiting, counts for nothing", s.counted === 0 && s.waiting === 1 && s.rate === null);
s = R.summariseEnquiries([enq(48 * H)], now);
ok("unanswered exactly 48h: now counts (as not answered)", s.counted === 1 && s.answered === 0 && s.waiting === 0 && s.rate === 0);
s = R.summariseEnquiries([enq(1 * H, 10 * 6e4)], now);
ok("answered after 10 minutes: counts at once, as answered", s.counted === 1 && s.answered === 1 && s.waiting === 0 && s.rate === 1);
s = R.summariseEnquiries([enq(10 * D, 9 * D)], now);
ok("a LATE reply (9 days) still counts as answered", s.answered === 1 && s.counted === 1);
ok("enquiry 30 days + 1 minute old is outside the window", R.summariseEnquiries([enq(30 * D + 6e4)], now).counted === 0);
ok("enquiry 29d23h old is inside it", R.summariseEnquiries([enq(30 * D - H)], now).counted === 1);
ok("typical reply time is the MEDIAN (one very slow reply doesn't drag it)", R.summariseEnquiries([enq(10 * D, 1 * H), enq(10 * D, 2 * H), enq(10 * D, 9 * D)], now).typicalReplyHours === 2);
ok("median of an even count is the mean of the middle two", R.summariseEnquiries([enq(10 * D, 1 * H), enq(10 * D, 3 * H)], now).typicalReplyHours === 2);
ok("no enquiries: rate null, no typical time", (s = R.summariseEnquiries([], now)).rate === null && s.typicalReplyHours === null && s.counted === 0);

console.log("\n=== Public display ===");
ok("under 3 counted enquiries: not rated publicly (shows as a new advertiser)", R.publicResponse(R.summariseEnquiries([enq(5 * D, H), enq(5 * D, H)], now)).rated === false);
const pr = R.publicResponse(R.summariseEnquiries([enq(5 * D, H), enq(5 * D, 3 * H), enq(5 * D), enq(5 * D, 2 * H)], now));
ok("4 counted, 3 answered: 75%, typical 2h", pr.rated && pr.ratePercent === 75 && pr.typicalReplyHours === 2, JSON.stringify(pr));

console.log("\n=== Exclusion threshold and recovery ===");
const mk = (answered, unanswered) => R.summariseEnquiries([...Array(answered).fill(0).map(() => enq(5 * D, H)), ...Array(unanswered).fill(0).map(() => enq(5 * D))], now);
ok("4 ignored enquiries: NOT hidden (too few to judge)", !R.hasPersistentlyLowResponse(mk(0, 4)));
ok("5 ignored enquiries: hidden", R.hasPersistentlyLowResponse(mk(0, 5)));
ok("1 of 5 answered (20%): hidden", R.hasPersistentlyLowResponse(mk(1, 4)));
ok("2 of 5 answered (40%): not hidden", !R.hasPersistentlyLowResponse(mk(2, 3)));
ok("3 of 10 answered = exactly 30%: not hidden (threshold is 'below 30%')", !R.hasPersistentlyLowResponse(mk(3, 7)));
ok("2 of 10 answered (20%): hidden", R.hasPersistentlyLowResponse(mk(2, 8)));
// recovery by replying to the waiting enquiries
const backlog = Array.from({ length: 6 }, () => enq(5 * D));
ok("RECOVERY: 6 ignored → hidden", R.hasPersistentlyLowResponse(R.summariseEnquiries(backlog, now)));
const afterReplies = backlog.map((e, i) => (i < 2 ? { ...e, repliedAt: now } : e));
ok("…after replying to 2 of them (2/6 = 33%) → visible again, immediately", !R.hasPersistentlyLowResponse(R.summariseEnquiries(afterReplies, now)));
// recovery by time: the ignored enquiries age out of the 30-day window
const old = Array.from({ length: 6 }, () => enq(29 * D + 23 * H));
ok("RECOVERY BY TIME: 6 ignored 29d23h ago → hidden", R.hasPersistentlyLowResponse(R.summariseEnquiries(old, now)));
ok("…2 hours later they leave the window → visible", !R.hasPersistentlyLowResponse(R.summariseEnquiries(old, new Date(now.getTime() + 2 * H))));
// new enquiries do not hurt until the grace passes
const fresh = [...backlog.map((e) => ({ ...e, repliedAt: now })), ...Array.from({ length: 10 }, () => enq(H))];
ok("10 brand-new unanswered enquiries (inside grace) don't hide someone who answered everything else", !R.hasPersistentlyLowResponse(R.summariseEnquiries(fresh, now)));

console.log("\n=== Response score (ranking input) ===");
ok("a new advertiser starts at 1.0 (benefit of the doubt)", R.responseScore(R.summariseEnquiries([], now)) === 1);
const sc = (a, u) => R.responseScore(mk(a, u));
ok("score falls as enquiries are ignored: 0 of 1 < 0 of 0; 0 of 5 < 0 of 1", sc(0, 1) < 1 && sc(0, 5) < sc(0, 1), `${sc(0, 1).toFixed(2)} ${sc(0, 5).toFixed(2)}`);
ok("score rises as enquiries are answered: 5 of 5 > 3 of 5 > 0 of 5", sc(5, 0) > sc(3, 2) && sc(3, 2) > sc(0, 5));
const slow = R.summariseEnquiries([enq(20 * D, 8 * D), enq(20 * D, 8 * D), enq(20 * D, 8 * D)], now);
const quick = R.summariseEnquiries([enq(20 * D, H), enq(20 * D, H), enq(20 * D, H)], now);
ok("same answer rate, slower replies score lower (7+ days → half)", R.responseScore(slow) < R.responseScore(quick) && Math.abs(R.responseScore(slow) / R.responseScore(quick) - 0.5) < 1e-9, `${R.responseScore(slow).toFixed(2)} vs ${R.responseScore(quick).toFixed(2)}`);
const day1 = R.summariseEnquiries([enq(20 * D, 24 * H), enq(20 * D, 24 * H), enq(20 * D, 24 * H)], now);
ok("replies within 24h carry no speed penalty", R.responseScore(day1) === R.responseScore(quick));

console.log("\n=== Ranking ===");
const L = (id, landlordId, over = {}) => ({ id, landlordId, createdAt: ago(5 * D), renewedAt: null, boldUntil: null, ...over });
const stats = (obj) => new Map(Object.entries(obj));
const order = (c, st) => R.rankListings(c, stats(st), now).ranked.map((r) => r.id).join(",");
ok("equal listings: the one whose advertiser answers more ranks higher", order([L("slow", "A"), L("good", "B")], { A: mk(1, 3), B: mk(4, 0) }) === "good,slow");
ok("newer beats older at equal response", order([L("old", "A", { createdAt: ago(20 * D) }), L("new", "B", { createdAt: ago(1 * D) })], {}) === "new,old");
ok("RESPONSE RANKING IS INDEPENDENT OF BOLD: two Bold ads are ordered by response rate", order([L("b-slow", "A", { boldUntil: ago(-D) }), L("b-good", "B", { boldUntil: ago(-D) })], { A: mk(1, 3), B: mk(4, 0) }) === "b-good,b-slow");
ok("a Bold ad ranks above an ordinary ad, even a newer one with a perfect record", order([L("plain", "A", { createdAt: ago(H) }), L("bold", "B", { createdAt: ago(40 * D), boldUntil: ago(-D) })], { A: mk(5, 0), B: mk(0, 2) }) === "bold,plain");
ok("an EXPIRED Bold ad is ordinary again", order([L("was-bold", "A", { createdAt: ago(10 * D), boldUntil: ago(1) }), L("newer", "B", { createdAt: ago(1 * D) })], {}) === "newer,was-bold");
ok("Bold expires exactly at boldUntil (the instant itself is no longer Bold)", !R.isBold({ boldUntil: now }, now) && R.isBold({ boldUntil: new Date(now.getTime() + 1) }, now));
// Renew
const renewed = L("renewed", "A", { createdAt: ago(30 * D), renewedAt: ago(1 * H) });
ok("RENEW bumps an old ad to the top of the new listings (ranked by the renew time, not creation)", order([renewed, L("mid", "B", { createdAt: ago(3 * D) })], {}) === "renewed,mid");
ok("…but a renewed ad with a bad record is placed below an equivalent good one (4.12: depends on response rate)", order([L("renewed-bad", "A", { createdAt: ago(30 * D), renewedAt: ago(1 * H) }), L("fresh-good", "B", { createdAt: ago(1 * H) })], { A: mk(1, 3), B: mk(5, 0) }) === "fresh-good,renewed-bad");
ok("renewing never changes the rank time backwards (rankTime = later of created / renewed)", R.rankTime({ createdAt: ago(H), renewedAt: ago(10 * D) }) === ago(H).getTime());
ok("two renewed ads: the more recent renew ranks higher at equal response", order([L("r1", "A", { createdAt: ago(30 * D), renewedAt: ago(5 * D) }), L("r2", "B", { createdAt: ago(30 * D), renewedAt: ago(1 * D) })], {}) === "r2,r1");
// renew cooldown
ok("Renew is refused inside the cooldown, allowed at exactly 24h", !R.renewStatus({ createdAt: ago(23 * H + 59 * 6e4), renewedAt: null }, now).allowed && R.renewStatus({ createdAt: ago(24 * H), renewedAt: null }, now).allowed);
ok("cooldown counts from the last renew when there is one", !R.renewStatus({ createdAt: ago(40 * D), renewedAt: ago(2 * H) }, now).allowed && R.renewStatus({ createdAt: ago(40 * D), renewedAt: ago(25 * H) }, now).allowed);
ok("nextRenewAt is last bump + 24h", R.renewStatus({ createdAt: ago(40 * D), renewedAt: ago(2 * H) }, now).nextRenewAt.getTime() === now.getTime() + 22 * H);

console.log("\n=== Exclusion in ranking + the Boosted exemption ===");
const hidden = (c, st) => R.rankListings(c, stats(st), now).hiddenIds.join(",");
ok("a persistently low responder's ads are left out of the ranking", hidden([L("x", "A"), L("y", "B")], { A: mk(0, 6), B: mk(5, 0) }) === "x" && order([L("x", "A"), L("y", "B")], { A: mk(0, 6), B: mk(5, 0) }) === "y");
ok("ALL of that advertiser's ads are hidden, not just one", hidden([L("x1", "A"), L("x2", "A")], { A: mk(0, 6) }) === "x1,x2");
ok("BOOSTED (active Bold) ad of the same low responder is NOT hidden", hidden([L("x", "A"), L("xb", "A", { boldUntil: ago(-D) })], { A: mk(0, 6) }) === "x" && order([L("x", "A"), L("xb", "A", { boldUntil: ago(-D) })], { A: mk(0, 6) }) === "xb");
ok("…and once the Bold period ends the exemption ends with it", hidden([L("xb", "A", { boldUntil: ago(1) })], { A: mk(0, 6) }) === "xb");
ok("an advertiser with no enquiries is never hidden", hidden([L("n", "A")], {}) === "");
ok("CONFIRMED BY THE CLIENT: Bold and Boosted are one feature (the flag is on, and an active Bold ad is Boosted)", R.BOLD_COUNTS_AS_BOOSTED === true && R.isBoosted({ boldUntil: ago(-D) }, now) && !R.isBoosted({ boldUntil: ago(1) }, now) && !R.isBoosted({ boldUntil: null }, now));
// The exemption is ONE switch: prove it by loading a copy of the module with the flag flipped.
const src = fs.readFileSync(API + "/src/lib/ad-rules.js", "utf8").replace("const BOLD_COUNTS_AS_BOOSTED = true;", "const BOLD_COUNTS_AS_BOOSTED = false;");
const m = new Module("copy"); m.paths = Module._nodeModulePaths(API + "/src/lib"); m._compile(src, API + "/src/lib/ad-rules-copy.js");
const R2 = m.exports;
ok("SEPARABLE: flipping the single flag makes Bold ads stop being exempt, and nothing else in the ranking changes",
  R2.rankListings([L("xb", "A", { boldUntil: ago(-D) })], stats({ A: mk(0, 6) }), now).hiddenIds.join() === "xb" && R2.rankListings([L("b", "A", { boldUntil: ago(-D) }), L("p", "B")], stats({}), now).ranked.map((r) => r.id).join() === "b,p");
ok("stable order for exact ties (by id)", order([L("b", "A"), L("a", "B")], {}) === "a,b");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
