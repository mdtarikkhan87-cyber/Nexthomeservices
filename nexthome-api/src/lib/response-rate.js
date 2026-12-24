const { Prisma } = require("@prisma/client");
const prisma = require("./prisma");
const { RESPONSE_WINDOW_DAYS, summariseEnquiries } = require("./ad-rules");

// Turns existing conversations and messages into each advertiser's enquiry record (the rules that
// score it are in lib/ad-rules.js). Nothing is stored: it is computed from the messages table, so
// it can't drift from what was really said. Only metadata is read (who sent a message, when); no
// message text, and archived messages (Terms 4.9) still count because they stay in the table.
//
// An enquiry is a conversation about a listing of the advertiser's in which the OTHER person wrote.
// The enquirer's account being deleted (anonymised) removes the enquiry: nobody can be replied to.
//
// landlordIds: restrict to these advertisers (an array), or null for every advertiser with an
// enquiry in the window.
async function loadEnquiries(landlordIds, { now = new Date(), db = prisma } = {}) {
  if (Array.isArray(landlordIds) && landlordIds.length === 0) return new Map();
  const since = new Date(now.getTime() - RESPONSE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const only = Array.isArray(landlordIds) ? Prisma.sql`AND l."landlordId" IN (${Prisma.join(landlordIds)})` : Prisma.empty;
  const rows = await db.$queryRaw`
    SELECT l."landlordId" AS "landlordId", first_in.at AS "receivedAt", first_out.at AS "repliedAt"
      FROM conversations c
      JOIN listings l ON l.id = c."listingId"
      JOIN users enq ON enq.id = CASE WHEN c."participantAId" = l."landlordId" THEN c."participantBId" ELSE c."participantAId" END
      CROSS JOIN LATERAL (
        SELECT min(m."createdAt") AS at FROM messages m
         WHERE m."conversationId" = c.id AND m."senderId" <> l."landlordId") first_in
      LEFT JOIN LATERAL (
        SELECT min(m."createdAt") AS at FROM messages m
         WHERE m."conversationId" = c.id AND m."senderId" = l."landlordId" AND m."createdAt" > first_in.at) first_out ON true
     WHERE first_in.at IS NOT NULL
       AND first_in.at > ${since}
       AND enq."anonymizedAt" IS NULL
       ${only}`;
  const byLandlord = new Map();
  for (const r of rows) {
    if (!byLandlord.has(r.landlordId)) byLandlord.set(r.landlordId, []);
    byLandlord.get(r.landlordId).push({ receivedAt: r.receivedAt, repliedAt: r.repliedAt });
  }
  return byLandlord;
}

/** Map<landlordId, summary>. An advertiser with no enquiries in the window has no entry (= "new"). */
async function getAdvertiserStats(landlordIds, { now = new Date(), db = prisma } = {}) {
  const enquiries = await loadEnquiries(landlordIds, { now, db });
  const stats = new Map();
  for (const [id, list] of enquiries) stats.set(id, summariseEnquiries(list, now));
  return stats;
}

module.exports = { getAdvertiserStats };
