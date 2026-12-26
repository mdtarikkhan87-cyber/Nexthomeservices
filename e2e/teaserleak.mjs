// What an ANONYMOUS caller receives: API (detail + search) and the server-rendered teaser page HTML/RSC payload.
import { ok, done, section, call, prisma, newLandlord, pay, signed, chargeSuccess, addListing, DAY, HOUR } from "../nexthome-api/tests/subhelpers.mjs";
const WEB = "http://localhost:3000";
const L = await newLandlord("leak"); await pay(L, "monthly");
const r = await addListing(L, 1);
const id = r.json.id;
await prisma.listing.update({ where: { id }, data: { status: "live", createdAt: new Date(Date.now() - 3 * DAY) } });
const init = await call("POST", "/payments/initialize", { token: L.token, body: { addon: "bold", listingId: id } });
await signed(chargeSuccess(init.json.reference, init.json.amount));
let tn = 0;
for (let i = 0; i < 4; i++) {
  const t = await prisma.user.create({ data: { name: `Leak T${++tn}`, email: `leak-${Date.now()}-${tn}@example.com`, passwordHash: "x" } });
  const c = await prisma.conversation.create({ data: { listingId: id, participantAId: t.id, participantBId: L.id } });
  const at = Date.now() - 5 * DAY;
  await prisma.message.create({ data: { conversationId: c.id, senderId: t.id, body: "SECRET-ENQUIRY-TEXT", createdAt: new Date(at) } });
  if (i < 3) await prisma.message.create({ data: { conversationId: c.id, senderId: L.id, body: "SECRET-REPLY-TEXT", createdAt: new Date(at + 2 * HOUR) } });
}
const KEYS = (o) => Object.keys(o).sort().join();
const WANT = ["rated", "ratePercent", "typicalReplyHours", "windowDays"].sort().join();
const DESC = "A tidy two bedroom flat number 1";

section("API, anonymous");
const detail = await call("GET", `/listings/${id}`);
const d = detail.json;
ok("detail: Bold is a boolean, the end date is NOT sent", d.isBold === true && !("boldUntil" in d));
ok("detail: response is exactly rated / ratePercent / typicalReplyHours / windowDays", KEYS(d.landlordResponse) === WANT, Object.keys(d.landlordResponse).join());
ok("detail: 3 of 4 answered = 75%", d.landlordResponse.ratePercent === 75);
ok("detail: gated fields still redacted (description empty, amenities empty, shared null)", d.description === "" && d.amenities.length === 0 && d.shared === null);
const raw = JSON.stringify(detail.json);
ok("detail: no counts, no private conversation text, no owner-only fields", !/enquiries|counted|answered|waiting|SECRET|nextRenewAt|"hidden"/.test(raw));
const list = await call("GET", "/listings?limit=50");
const item = list.json.listings.find((l) => l.id === id);
ok("search: same shape, no end date, no counts", item.isBold === true && !("boldUntil" in item) && KEYS(item.landlordResponse) === WANT && !/SECRET|counted|enquiries/.test(JSON.stringify(item)));
ok("search: no owner-only nextRenewAt", !("nextRenewAt" in item));

section("Teaser page, anonymous (HTML + embedded payload)");
const html = await (await fetch(`${WEB}/listing/${id}`)).text();
ok("the page renders the three ad signals", /Bold ad/.test(html) && /Posted 3 days ago/.test(html) && /Replies to 75% of enquiries/.test(html));
ok("the description is NOT anywhere in the page or its payload", !html.includes(DESC));
const bad = [["boldUntil", /boldUntil/], ["enquiries as a data key", /\\?"enquiries\\?"\s*:/], ["counted", /\\?"counted\\?"/], ["private text", /SECRET/], ["landlordId key", /landlordId/], ["nextRenewAt", /nextRenewAt/]].filter(([, re]) => re.test(html)).map(([n]) => n);
ok("no end date, no counts, no private text, no landlord id in the page", bad.length === 0 && !html.includes(L.id), bad.join(", "));
ok("the gallery beyond the lead photo is not in the payload (only a count)", !/galleryUrls/.test(html));
await done();
