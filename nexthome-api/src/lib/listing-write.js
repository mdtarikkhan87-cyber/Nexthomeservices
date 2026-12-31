// WRITES THAT CAN CHANGE WHETHER A LISTING IS VISIBLE, and so pause or resume its Bold time
// (lib/ad-rules.js, "BOLD PAUSE"). Every route that changes status, isPublished or availability on a
// listing goes through here, so the pause rule lives in one place.
//
// CONCURRENCY: the write is conditional. It only applies if the listing's visibility and Bold fields
// are still exactly what was read; if anything changed in between, the listing is read again and the
// change is worked out again. So two simultaneous republishes give the paused time back once, and an
// unpublish racing a Bold purchase pauses the time the purchase added instead of losing it.
const prisma = require("./prisma");
const { boldPauseChange } = require("./ad-rules");

const ATTEMPTS = 5;

/** The columns the pause decision depends on: the conditional write matches all of them. */
const unchanged = (l) => ({
  id: l.id,
  status: l.status,
  isPublished: l.isPublished,
  availability: l.availability,
  boldUntil: l.boldUntil,
  boldPausedSeconds: l.boldPausedSeconds,
});

const withoutUndefined = (data) => Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));

/**
 * @param id listing id
 * @param build (before) => { data, ...extra } | { error: [status, body] }. Called with the listing as it
 *   is right now (again on every retry), so checks and derived values always use current data.
 * @returns { notFound: true } | { error } | { before, listing, bold, ...extra } where `bold` is the
 *   pause/resume that was applied (null when Bold was unaffected).
 */
async function updateListingVisibility(id, build, { db = prisma, clock = () => new Date() } = {}) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const before = await db.listing.findUnique({ where: { id } });
    if (!before) return { notFound: true };
    const built = await build(before);
    if (built.error) return built;
    const { data, ...extra } = built;
    const now = clock();
    const bold = boldPauseChange(before, { ...before, ...withoutUndefined(data) }, now);
    const res = await db.listing.updateMany({ where: unchanged(before), data: { ...data, ...(bold || {}) } });
    if (res.count === 1) return { ...extra, before, bold, listing: await db.listing.findUnique({ where: { id } }) };
  }
  throw new Error(`listing ${id} kept changing while it was being updated`);
}

/**
 * Pause the Bold time of every visible Bold listing a landlord has, before they are all hidden at
 * once (account deletion). Runs inside the caller's interactive transaction `tx`; the rows are
 * locked first, so a conditional write racing it waits, then sees the change and works it out again.
 */
async function pauseBoldForLandlord(tx, landlordId, now) {
  await tx.$queryRaw`SELECT id FROM listings WHERE "landlordId" = ${landlordId} FOR UPDATE`;
  const rows = await tx.listing.findMany({ where: { landlordId, boldUntil: { gt: now } } });
  let paused = 0;
  for (const l of rows) {
    const bold = boldPauseChange(l, { ...l, isPublished: false }, now);
    if (!bold) continue;
    await tx.listing.update({ where: { id: l.id }, data: bold });
    paused++;
  }
  return paused;
}

module.exports = { updateListingVisibility, pauseBoldForLandlord };
