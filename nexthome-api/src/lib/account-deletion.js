const prisma = require("./prisma");
const { revokeAllForUser } = require("./refresh-tokens");
const { pauseBoldForLandlord } = require("./listing-write");
const { ACTOR, publishAccountChange, publishListingChange, publishServiceChange, publishAdChange } = require("./realtime");

// ACCOUNT DELETION, step 1 of 2: the owner asks (this file); the purge later
// removes the data once the grace period is over (lib/account-purge.js).
//
// Nothing is deleted here. Asking:
//   - marks the account (deletionRequestedAt) and records when the purge becomes
//     due (deletionScheduledFor = now + GRACE_DAYS);
//   - unpublishes everything the account owns (listings, services, ads) in the
//     SAME transaction, so the account is never marked as pending while its
//     content is still public. The rows stay in the database;
//   - signs the user out everywhere (all refresh tokens revoked).
// While pending, the account can only log in to cancel (see
// middleware/restrict-pending-deletion.js).
//
// 30 days: the app had no existing retention/deletion convention (the Privacy
// page still carries a "[CLIENT TO CONFIRM: retention period]" placeholder), so
// this is the usual default. It is the one number to change.
const GRACE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function graceEndsAt(from = new Date()) {
  return new Date(from.getTime() + GRACE_DAYS * DAY_MS);
}

// The one wording for "you can't use the account right now", shared by the API
// error and the login banner.
function pendingMessage(scheduledFor) {
  const when = new Date(scheduledFor).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return `Your account is scheduled for deletion on ${when}. Log in to cancel.`;
}

// Starts the grace period for `userId`. The caller has already checked the
// password and that the account is not an admin or already pending.
async function requestDeletion(userId, now = new Date()) {
  const scheduledFor = graceEndsAt(now);

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: { deletionRequestedAt: now, deletionScheduledFor: scheduledFor },
    });
    // Hiding the listings pauses any Bold time they have left (lib/ad-rules.js, BOLD PAUSE); it
    // starts again only if the deletion is cancelled and the owner publishes the ad again.
    await pauseBoldForLandlord(tx, userId, now);
    await tx.listing.updateMany({ where: { landlordId: userId }, data: { isPublished: false } });
    await tx.serviceListing.updateMany({ where: { providerId: userId }, data: { isPublished: false } });
    await tx.advertisement.updateMany({ where: { advertiserId: userId }, data: { isPublished: false } });
  });

  // Committed. Everything below is best-effort tidying: the request has already
  // succeeded, so a failure here must not turn it into an error.
  try {
    await revokeAllForUser(userId);
  } catch (err) {
    console.error("[account-deletion] revoking sessions failed:", err.message);
  }
  try {
    const [listings, services, ads] = await Promise.all([
      prisma.listing.findMany({ where: { landlordId: userId } }),
      prisma.serviceListing.findMany({ where: { providerId: userId } }),
      prisma.advertisement.findMany({ where: { advertiserId: userId } }),
    ]);
    // Tells the owner's other tabs, and everyone who saved one of the listings
    // (their Saved list hides unpublished listings), to refresh.
    for (const l of listings) await publishListingChange(l, ACTOR.SELF);
    for (const s of services) publishServiceChange(s, ACTOR.SELF);
    for (const a of ads) publishAdChange(a, ACTOR.SELF);
    publishAccountChange(userId, { deletionScheduledFor: scheduledFor.toISOString() });
  } catch (err) {
    console.error("[account-deletion] live updates failed:", err.message);
  }

  return { deletionRequestedAt: now, deletionScheduledFor: scheduledFor };
}

// Cancels a pending deletion. Only valid while the grace period is still
// running: once `deletionScheduledFor` has passed the account is due for the
// purge and can no longer be cancelled. The conditional update makes that check
// atomic, so a cancel cannot slip in beside a purge.
//
// Content is deliberately NOT republished: the owner publishes each listing,
// service and ad again by hand.
async function cancelDeletion(userId, now = new Date()) {
  const result = await prisma.user.updateMany({
    where: { id: userId, deletionRequestedAt: { not: null }, anonymizedAt: null, deletionScheduledFor: { gt: now } },
    data: { deletionRequestedAt: null, deletionScheduledFor: null },
  });
  if (result.count === 1) {
    publishAccountChange(userId, { deletionScheduledFor: null });
    return "cancelled";
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { deletionRequestedAt: true, deletionScheduledFor: true },
  });
  if (!user || !user.deletionRequestedAt) return "not-pending";
  return "grace-over";
}

module.exports = { GRACE_DAYS, graceEndsAt, pendingMessage, requestDeletion, cancelDeletion };
