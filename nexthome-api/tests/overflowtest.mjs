// LOCAL ONLY. Price/number overflow handling on GET /listings (filters) and POST/PATCH /listings (writes).
import { call, ok, done, section, newLandlord, compLandlord, addListing, listingBody, prisma } from "./subhelpers.mjs";

const MAX = 2147483647;
const get = (q) => call("GET", "/listings" + (q ? "?" + q : ""));

section("search filters: out-of-range numbers are answered, not 500s");
const all = await get("");
ok("baseline search ok with live listings", all.status === 200 && all.json.pagination.total > 0, `total=${all.json?.pagination?.total}`);
const total = all.json.pagination.total;
for (const q of ["minPrice=999999999999", `minPrice=${MAX + 1}`, "minPrice=99999999999999999999", "bedrooms=99999999999", `bedrooms=${MAX + 1}`]) {
  const r = await get(q);
  ok(`${q} -> 200, empty page, normal shape`, r.status === 200 && Array.isArray(r.json.listings) && r.json.listings.length === 0
    && r.json.pagination.total === 0 && r.json.pagination.totalPages === 0 && r.json.pagination.page === 1 && r.json.pagination.limit === 20, `status=${r.status}`);
}
for (const q of ["maxPrice=999999999999", `maxPrice=${MAX + 1}`, `maxPrice=${MAX}`, `minPrice=0&maxPrice=999999999999`]) {
  const r = await get(q);
  ok(`${q} -> 200 and behaves as 'no upper limit'`, r.status === 200 && r.json.pagination.total === total, `status=${r.status} total=${r.json?.pagination?.total}/${total}`);
}
const edge = await get(`minPrice=${MAX}`);
ok(`minPrice=${MAX} (the largest storable) -> 200 empty`, edge.status === 200 && edge.json.pagination.total === 0);
const mixed = await get(`minPrice=${MAX + 5}&maxPrice=${MAX + 9}&state=Lagos&page=2&limit=5`);
ok("big min + big max + other filters + paging -> 200 empty, page/limit echoed", mixed.status === 200 && mixed.json.pagination.total === 0 && mixed.json.pagination.page === 2 && mixed.json.pagination.limit === 5);

section("search filters: still strict about nonsense, and normal filters unchanged");
for (const q of ["minPrice=abc", "maxPrice=-1", "minPrice=1.5", "bedrooms=-2", "minPrice=1e12"]) {
  const r = await get(q);
  ok(`${q} -> 400`, r.status === 400, `status=${r.status}`);
}
const prices = (await get("limit=50")).json.listings.map((l) => l.price).sort((a, b) => a - b);
const mid = prices[Math.floor(prices.length / 2)];
const expectMin = prices.filter((p) => p >= mid).length, expectMax = prices.filter((p) => p <= mid).length;
ok("minPrice at a real price still filters correctly", (await get(`minPrice=${mid}`)).json.pagination.total === expectMin, `mid=${mid}`);
ok("maxPrice at a real price still filters correctly", (await get(`maxPrice=${mid}`)).json.pagination.total === expectMax);
ok("min+max range still filters", (await get(`minPrice=${mid}&maxPrice=${mid}`)).json.pagination.total === prices.filter((p) => p === mid).length);
ok("minPrice=0 returns everything", (await get("minPrice=0")).json.pagination.total === total);

section("writes: a too-large number is a 400 with a readable message, never a 500");
const L = await compLandlord(await newLandlord("ovf")); // no free tier: posting needs plan access
const good = await addListing(L, 1);
ok("normal listing still creates (201)", good.status === 201, `status=${good.status} ${JSON.stringify(good.json).slice(0, 120)}`);
const id = good.json?.id ?? good.json?.listing?.id;
for (const [field, val] of [["price", MAX + 1], ["price", 999999999999], ["bedrooms", MAX + 1], ["bathrooms", 99999999999]]) {
  const r = await call("POST", "/listings", { token: L.token, body: { ...listingBody(2), [field]: val } });
  const msg = r.json?.errors?.find((e) => e.path === field)?.msg ?? "";
  ok(`POST ${field}=${val} -> 400 with message`, r.status === 400 && /too large/i.test(msg), `status=${r.status} msg="${msg}"`);
}
const L2 = await compLandlord(await newLandlord("ovf2"));
const nan = await call("POST", "/listings", { token: L2.token, body: { ...listingBody(5), price: "abc" } });
const nanMsg = nan.json?.errors?.find((e) => e.path === "price")?.msg ?? "";
ok("POST price='abc' -> 400 and NOT labelled 'too large'", nan.status === 400 && nanMsg && !/too large/i.test(nanMsg), `msg="${nanMsg}"`);
const neg = await call("POST", "/listings", { token: L2.token, body: { ...listingBody(5), price: -5 } });
ok("POST price=-5 -> 400 and NOT labelled 'too large'", neg.status === 400 && !/too large/i.test(neg.json?.errors?.find((e) => e.path === "price")?.msg ?? ""));
const atMax = await call("POST", "/listings", { token: L2.token, body: { ...listingBody(3), price: MAX } });
ok(`POST price=${MAX} (largest storable) -> 201`, atMax.status === 201, `status=${atMax.status} ${JSON.stringify(atMax.json).slice(0, 100)}`);
if (id) {
  for (const [field, val] of [["price", MAX + 1], ["bedrooms", 99999999999], ["bathrooms", MAX + 1]]) {
    const r = await call("PATCH", `/listings/${id}`, { token: L.token, body: { [field]: val } });
    ok(`PATCH ${field}=${val} -> 400`, r.status === 400, `status=${r.status}`);
  }
  const okPatch = await call("PATCH", `/listings/${id}`, { token: L.token, body: { price: 1500000 } });
  ok("PATCH with a normal price still works", okPatch.status === 200, `status=${okPatch.status}`);
}
const sharedBase = { ...listingBody(4), occupancyType: "shared" };
const sharedOk = (over = {}) => ({ totalRooms: 2, bathroomType: "shared_bath", kitchenShared: true, maxOccupantsPerRoom: 2, rentPerRoom: 100000, rooms: ["Room A", "Room B"], ...over });
const L3 = await compLandlord(await newLandlord("ovf3"));
const sOk = await call("POST", "/listings", { token: L3.token, body: { ...sharedBase, shared: sharedOk() } });
ok("shared listing with normal numbers still creates (201)", sOk.status === 201, `status=${sOk.status} ${JSON.stringify(sOk.json).slice(0, 140)}`);
for (const [k, v] of [["rentPerRoom", MAX + 1], ["totalRooms", 99999999999], ["maxOccupantsPerRoom", MAX + 1]]) {
  const r = await call("POST", "/listings", { token: L.token, body: { ...sharedBase, shared: sharedOk({ [k]: v }) } });
  const hit = r.json?.errors?.length === 1 && r.json.errors[0].path === `shared.${k}` && /too large/i.test(r.json.errors[0].msg);
  ok(`POST shared.${k}=${v} -> 400 'too large' (no 500)`, r.status === 400 && hit, `status=${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);
}
await prisma.$disconnect().catch(() => {});
await done();
