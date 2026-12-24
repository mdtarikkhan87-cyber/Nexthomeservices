const prisma = require("./prisma");
const { slotsFor, allowanceFrom, isRunning } = require("./billing");
const { ALLOWANCE_WINDOW_DAYS, PLANS, FREE_PLAN } = require("./payment-plans");

// How many property listings may this landlord post right now, and how many have they used?
// The rules are in lib/billing.js; this only gathers the facts.
//
//   * Access comes from the landlord role's `subscriptionState`, whoever set it (a confirmed
//     payment or an admin comp): "active" gets the paid allowance, anything else the free one.
//   * A listing uses a slot for ALLOWANCE_WINDOW_DAYS (28) from its own creation date. A listing
//     an admin rejected does not use a slot.
//   * Only property listings count today: the subscription (and so the allowance) exists for the
//     landlord role. Service listings and ads have no allowance yet.
async function getListingAllowance(userId, { now = new Date(), db = prisma } = {}) {
  const since = new Date(now.getTime() - ALLOWANCE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const [role, sub, listings] = await Promise.all([
    db.userRole.findUnique({ where: { userId_role: { userId, role: "landlord" } }, select: { subscriptionState: true, subscriptionExpiresAt: true } }),
    db.subscription.findUnique({ where: { userId } }),
    db.listing.findMany({ where: { landlordId: userId, status: { not: "rejected" }, createdAt: { gt: since } }, select: { createdAt: true } }),
  ]);
  const roleActive = role?.subscriptionState === "active";
  const slots = slotsFor({ roleActive, sub, now });
  const a = allowanceFrom({ slots, listingCreatedAts: listings.map((l) => l.createdAt), now });
  const paid = roleActive && isRunning(sub, now) ? PLANS[sub.plan] : null;
  return { ...a, windowDays: ALLOWANCE_WINDOW_DAYS, tier: paid ? paid.key : roleActive ? "comp" : FREE_PLAN.key };
}

module.exports = { getListingAllowance };
