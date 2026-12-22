const prisma = require("./prisma");

// MESSAGE RETENTION (Terms 4.9). Messages are ARCHIVED, never deleted, once they are
// more than ARCHIVE_AFTER_DAYS old, counted from when they were SENT (createdAt):
//
//   * an archived message has archivedAt set;
//   * the two people in the conversation no longer see it (routes/conversations.routes.js
//     only ever reads archivedAt = null);
//   * it stays in the database, and an admin can still read it (routes/admin.routes.js:
//     GET /admin/conversations/:id/messages, which logs every view);
//   * running this again changes nothing it has already done.
//
// Which messages are NOT touched: there are none to exclude today. The schema has no
// "under investigation" or "flagged for moderation" marker on a message or a
// conversation (a ComplaintTicket belongs to the person who filed it and does not point at
// a conversation), so there is nothing to check. If such a marker is added, exclude it in
// eligibleWhere() below, the one place that decides what is archived.
const ARCHIVE_AFTER_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 5000;

const cutoffFor = (now) => new Date(now.getTime() - ARCHIVE_AFTER_DAYS * DAY_MS);

// Not archived yet, and sent before the cutoff.
const eligibleWhere = (cutoff) => ({ archivedAt: null, createdAt: { lt: cutoff } });

async function counts(db) {
  const [total, archived] = await Promise.all([db.message.count(), db.message.count({ where: { archivedAt: { not: null } } })]);
  return { total, visible: total - archived, archived };
}

// What an archive run would do now: how many messages, in how many conversations, and
// how old they are.
async function eligibleSummary(db, cutoff) {
  const where = eligibleWhere(cutoff);
  const [agg, [{ conversations }]] = await Promise.all([
    db.message.aggregate({ where, _count: { _all: true }, _min: { createdAt: true }, _max: { createdAt: true } }),
    db.$queryRaw`SELECT count(DISTINCT "conversationId")::int AS conversations FROM messages
                 WHERE "archivedAt" IS NULL AND "createdAt" < ${cutoff}`,
  ]);
  return {
    messages: agg._count._all,
    conversations,
    oldestSent: agg._min.createdAt?.toISOString() ?? null,
    newestSent: agg._max.createdAt?.toISOString() ?? null,
  };
}

// Archives every eligible message as of `now`. With dryRun (the default) it only reports.
// Real runs go in batches, so a large backlog never becomes one huge statement or a long
// lock, and an interrupted run simply resumes where it stopped next time.
async function archiveOldMessages({ now = new Date(), dryRun = true, db = prisma, batchSize = BATCH_SIZE } = {}) {
  const cutoff = cutoffFor(now);
  const before = await counts(db);
  const eligible = await eligibleSummary(db, cutoff);

  let archivedNow = 0;
  if (!dryRun) {
    for (;;) {
      const batch = await db.message.findMany({ where: eligibleWhere(cutoff), select: { id: true }, orderBy: { createdAt: "asc" }, take: batchSize });
      if (batch.length === 0) break;
      // The conditions are repeated so a message archived (or, one day, protected) in between is never overwritten.
      const done = await db.message.updateMany({ where: { id: { in: batch.map((m) => m.id) }, ...eligibleWhere(cutoff) }, data: { archivedAt: now } });
      archivedNow += done.count;
      if (done.count === 0) break;
    }
  }

  const after = dryRun
    ? { total: before.total, visible: before.visible - eligible.messages, archived: before.archived + eligible.messages }
    : await counts(db);

  return {
    now: now.toISOString(),
    dryRun,
    archiveAfterDays: ARCHIVE_AFTER_DAYS,
    cutoff: cutoff.toISOString(),
    before,
    eligible,
    archivedNow,
    // After a dry run this is what the numbers WOULD be.
    after,
  };
}

module.exports = { ARCHIVE_AFTER_DAYS, archiveOldMessages, cutoffFor, eligibleWhere };
