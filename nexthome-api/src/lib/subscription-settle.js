const { Prisma } = require("@prisma/client");
const prisma = require("./prisma");
const { publishRoleChange, ACTOR } = require("./realtime");

// At the end of a paid period the account's access ends (Terms 5.3; there is no free tier to fall
// back to, PRD 6.5, so it simply has no plan until it pays again), with no job that has to be
// running for it to be true. Listings already posted are not touched.
//
// A landlord's access is the role's `subscriptionState` ("active" / "inactive"), the SAME field an
// admin comp sets, and every existing check reads it. A PAID period additionally stamps
// `subscriptionExpiresAt` on that role; an admin comp leaves it NULL (no end). This function flips
// every role whose paid period has run out back to "inactive" and clears the stamp, so an admin
// comp is never touched. It is one cheap indexed UPDATE, run before anything that reads access
// (login, /auth/me, refresh, listing creation, the payments routes, the admin user list), and the
// scripts/expire-subscriptions.js job runs the same thing on a schedule so open accounts that
// nobody is reading still settle.
//
// Pass `userId` to settle one account, or nothing to settle everyone who is due.
async function settleExpiredSubscriptions({ userId, now = new Date(), db = prisma, notify = true } = {}) {
  const lapsed = await db.$queryRaw`
    UPDATE user_roles
       SET "subscriptionState" = 'inactive', "subscriptionExpiresAt" = NULL, "updatedAt" = ${now}
     WHERE role = 'landlord' AND "subscriptionState" = 'active'
       AND "subscriptionExpiresAt" IS NOT NULL AND "subscriptionExpiresAt" <= ${now}
       ${userId ? Prisma.sql`AND "userId" = ${userId}` : Prisma.empty}
    RETURNING "userId"`;
  // The subscription row's own status follows, for anyone reading it directly.
  await db.$executeRaw`UPDATE subscriptions SET status = 'expired', "updatedAt" = ${now}
                        WHERE status = 'active' AND "currentPeriodEnd" <= ${now}`;
  if (notify) {
    for (const { userId: id } of lapsed) {
      try {
        const role = await db.userRole.findUnique({ where: { userId_role: { userId: id, role: "landlord" } } });
        if (role) publishRoleChange(id, role, ACTOR.SELF);
      } catch {
        /* the change is saved; a missed live update is harmless */
      }
    }
  }
  return { settled: lapsed.length, userIds: lapsed.map((r) => r.userId) };
}

module.exports = { settleExpiredSubscriptions };
