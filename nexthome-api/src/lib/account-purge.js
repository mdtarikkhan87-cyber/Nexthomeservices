const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { Prisma } = require("@prisma/client");

const prisma = require("./prisma");
const s3 = require("./s3");
const { USER_AUDIT_ACTIONS, auditUserSubject, anonymizeAuditTitle, DELETED_NAME } = require("./audit-subject");
const { preRegistrationFolder } = require("./document-key");
const { classifyStoredValue, ownerPrefixOf } = require("./stored-files");

// ACCOUNT DELETION, step 2 of 2: the purge. For every account whose grace period
// is over (deletionScheduledFor <= now, not yet anonymised, not an admin) it
//
//   1. finds the account's uploaded files and deletes them from S3:
//        - listing photos, service photos and ad images: by the keys STORED ON THE
//          ACCOUNT'S OWN ROWS (never by guessing a prefix);
//        - trust documents: from the stored keys AND a listing of the account's two
//          document folders, the only prefix sweeps: documents/<userId>/ (signed-in
//          uploads) and documents/pending-<sha256 of phone>/ (signup uploads), to
//          catch documents that were replaced, abandoned or rejected and are no
//          longer referenced by any row;
//      If ANY object cannot be deleted the account is SKIPPED with the database
//      untouched, so the next run retries it. Nothing is ever left orphaned in S3
//      with its database rows already gone.
//   2. in ONE transaction, deletes the account's content and anonymises the row.
//
// What is deleted, kept, and why:
//   deleted   saved homes, listings (and via cascade their shared-property details,
//             rooms and everyone's saved rows for them), services, ads, feedback,
//             roles (and their stored document keys), a company's CAC certificate and
//             proof of address, OTP/verification/reset/refresh
//             tokens, and any conversation whose OTHER participant is also gone.
//             pre-registration (signup) OTP rows for the account's phone number.
//             a subscription (its payments stay: see KEPT).
//   unlinked  complaint tickets: the ticket stays for the team, loses its user link.
//   renamed   admin audit-log entries naming the account: the entry stays, the name
//             becomes "Deleted user" and a noted document key is dropped. See
//             erasePersonalTraces() for its limits.
//   KEPT      messages and the conversations around them (the other person's
//             history stays intact; the sender reads as "Deleted user"), payment
//             records (financial records, still linked to the anonymised row), and
//             ratings: both those the user WROTE and those left ABOUT them. A rating
//             is part of someone else's trust history, so it is not deleted with
//             the account; it simply shows "Deleted user" as the reviewer.
//   cleared   see tombstoneData().
//
// The user row is anonymised in place, not deleted, because messages, conversations,
// ratings and payments reference it with ON DELETE RESTRICT.

const UPLOAD_ROOT = path.join(__dirname, "..", "..", "uploads");

function localPath(key) {
  const resolved = path.normalize(path.join(UPLOAD_ROOT, key));
  if (resolved !== UPLOAD_ROOT && !resolved.startsWith(UPLOAD_ROOT + path.sep)) throw new Error("Refusing a path outside uploads/.");
  return resolved;
}

function listLocalFiles(prefix) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === "ENOENT") return;
      throw err;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(path.relative(UPLOAD_ROOT, full).split(path.sep).join("/"));
    }
  };
  walk(localPath(prefix));
  return out;
}

function unlinkLocal(key) {
  try {
    fs.unlinkSync(localPath(key));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

// Where files live. S3 when it is configured; otherwise the local uploads/ folder
// (development). Tests pass their own.
const defaultStorage = {
  label: () => (s3.isConfigured() ? "S3" : "local disk (uploads/)"),
  listKeys: async (prefix) => (s3.isConfigured() ? s3.listObjectKeys(prefix) : listLocalFiles(prefix)),
  deleteKey: async (key) => {
    if (s3.isConfigured()) await s3.deleteObject(key);
    else unlinkLocal(key);
  },
  // A /dev-fake-file/ URL always means a file under uploads/.
  deleteLocalFile: async (key) => unlinkLocal(key),
};

// The fields the anonymised row is left with. Email, password hash and phone are
// destroyed, not just hidden: the real values are overwritten and cannot be
// recovered. Email and passwordHash are NOT NULL columns (and email is unique), so
// they hold unique placeholders instead of NULL: the email is derived from the
// internal id and contains nothing personal; the password hash is random and is
// not a valid bcrypt hash, so no password can ever match it.
function tombstoneData(userId, now) {
  return {
    name: DELETED_NAME,
    email: `deleted-${userId}@deleted.invalid`,
    phone: null,
    passwordHash: `!${crypto.randomBytes(32).toString("hex")}`,
    motherMaidenName: null,
    dateOfBirth: null,
    companyName: null,
    emailVerifiedAt: null,
    phoneVerifiedAt: null,
    isAdmin: false,
    deletionScheduledFor: null, // no longer "due": the selector skips it
    anonymizedAt: now,
    // deletionRequestedAt is kept: when the owner asked, for the record.
  };
}

// The stored phone as it is and trimmed: signup verified the trimmed form. Empty
// for an account without a phone, so nothing is ever matched on a blank value.
const phoneForms = (phone) => [...new Set([phone, phone?.trim()].filter(Boolean))];

// Two places hold the person's details outside their own rows. With apply: false this only
// counts (the dry run); with apply: true it changes them. `user` must be read BEFORE the row
// is anonymised, and this must run before the roles are deleted.
//
//   * pre_registration_otps has the phone number from signup verification, linked by VALUE.
//     The row for the CURRENT phone is deleted here. The row for an EARLIER phone is deleted
//     when the phone is changed (PATCH /auth/me, routes/auth.routes.js), so none is left
//     stranded; rows from before that rule existed, for a number since replaced, cannot be
//     found (nothing records the old number).
//   * audit_log_entries holds the name in itemTitle ("<name> — <role>", lib/audit-subject.js).
//       1. BY ACCOUNT ID: every entry whose userId is this account and whose action names a
//          person is rewritten to "Deleted user — <role>", whatever name it carried when it
//          was written. This is exact: renaming or sharing a name makes no difference.
//       2. BY NAME, only for LEGACY entries (userId null: written before the column existed
//          and not traceable by the migration). Only entries for a role this account holds
//          are touched, and if ANOTHER live account has the same name and role an entry
//          could be about either person, so it is left as it is and counted as ambiguous.
//          LIMIT: this fallback still only knows the CURRENT name; a legacy entry written
//          under an earlier name is not found.
async function erasePersonalTraces(db, user, { apply }) {
  // Never query with an empty list or a missing phone: an undefined filter value
  // would match every row.
  const phones = phoneForms(user.phone);
  let otpRows = 0;
  if (phones.length > 0) {
    const where = { phone: { in: phones } };
    otpRows = apply ? (await db.preRegistrationOtp.deleteMany({ where })).count : await db.preRegistrationOtp.count({ where });
  }

  // 1. By id.
  let anonymizedById = 0;
  const known = await db.auditLogEntry.findMany({
    where: { userId: user.id, action: { in: USER_AUDIT_ACTIONS } },
    select: { id: true, itemTitle: true },
  });
  for (const entry of known) {
    const next = anonymizeAuditTitle(entry.itemTitle);
    if (next === entry.itemTitle) continue; // already anonymised (a repeat run)
    anonymizedById += 1;
    if (apply) await db.auditLogEntry.update({ where: { id: entry.id }, data: { itemTitle: next } });
  }

  // 2. Legacy entries, by name.
  let anonymizedByName = 0;
  let ambiguous = 0;
  const roles = await db.userRole.findMany({ where: { userId: user.id }, select: { role: true } });
  for (const { role } of roles) {
    const subject = auditUserSubject(user.name, role);
    // starts_with, not LIKE: a name containing "%" or "_" must not act as a wildcard.
    // The suffix form is written when a rejection clears a document.
    const match = Prisma.sql`"userId" IS NULL AND action IN (${Prisma.join(USER_AUDIT_ACTIONS)})
      AND ("itemTitle" = ${subject} OR starts_with("itemTitle", ${`${subject} (cleared document: `}))`;
    const namesakes = await db.user.count({
      where: { id: { not: user.id }, name: user.name, anonymizedAt: null, roles: { some: { role } } },
    });
    if (apply && namesakes === 0) {
      anonymizedByName += await db.$executeRaw`
        UPDATE audit_log_entries
        -- A rejection noted the document's key, which holds the original file name and a
        -- hash of the phone number. The file is deleted by this purge, so drop the key.
        SET "itemTitle" = ${auditUserSubject(DELETED_NAME, role)}
          || CASE WHEN "itemTitle" = ${subject} THEN '' ELSE ' (cleared document)' END
        WHERE ${match}`;
    } else {
      const [{ n }] = await db.$queryRaw`SELECT count(*)::int AS n FROM audit_log_entries WHERE ${match}`;
      if (namesakes > 0) ambiguous += n;
      else anonymizedByName += n;
    }
  }

  return {
    preRegistrationOtpRowsDeleted: otpRows,
    // The total, as before; the two lines below say how it splits.
    auditLogEntriesAnonymized: anonymizedById + anonymizedByName,
    auditLogEntriesAnonymizedById: anonymizedById,
    auditLogEntriesAnonymizedByName: anonymizedByName,
    auditLogEntriesLeftAmbiguous: ambiguous,
  };
}

// Is this S3 key named by a row that belongs to somebody ELSE? A listing's photo
// URL only has to be an http(s) URL, so one account can point a row at another
// account's object. Without this check, deleting the first account would delete
// the second account's image. Substring match (strpos), not LIKE, because keys
// contain "_" and "%" would otherwise act as wildcards.
async function referencedByAnotherAccount(db, key, userId) {
  const rows = await db.$queryRaw`
    SELECT 1 AS hit WHERE
      EXISTS (SELECT 1 FROM listings WHERE "landlordId" <> ${userId}
              AND (strpos(COALESCE("photoUrl", ''), ${key}) > 0
                   OR EXISTS (SELECT 1 FROM unnest("galleryUrls") AS u WHERE strpos(u, ${key}) > 0)))
      OR EXISTS (SELECT 1 FROM service_listings WHERE "providerId" <> ${userId} AND strpos(COALESCE("photoUrl", ''), ${key}) > 0)
      OR EXISTS (SELECT 1 FROM advertisements WHERE "advertiserId" <> ${userId} AND strpos("imageUrl", ${key}) > 0)
      OR EXISTS (SELECT 1 FROM user_roles WHERE "userId" <> ${userId} AND strpos(COALESCE("documentUrl", ''), ${key}) > 0)
      OR EXISTS (SELECT 1 FROM user_documents WHERE "userId" <> ${userId} AND strpos("documentUrl", ${key}) > 0)`;
  return rows.length > 0;
}

// Works out every file belonging to the account. Reads the rows; touches nothing.
async function planFiles(userId, phone, storage) {
  const [roles, companyDocuments, listings, services, ads] = await Promise.all([
    prisma.userRole.findMany({ where: { userId }, select: { documentUrl: true } }),
    prisma.userDocument.findMany({ where: { userId }, select: { documentUrl: true } }),
    prisma.listing.findMany({ where: { landlordId: userId }, select: { photoUrl: true, galleryUrls: true } }),
    prisma.serviceListing.findMany({ where: { providerId: userId }, select: { photoUrl: true } }),
    prisma.advertisement.findMany({ where: { advertiserId: userId }, select: { imageUrl: true } }),
  ]);

  const stored = [
    ...roles.map((r) => ["document", r.documentUrl]),
    ...companyDocuments.map((d) => ["document", d.documentUrl]),
    ...listings.flatMap((l) => [["listing photo", l.photoUrl], ...(l.galleryUrls ?? []).map((u) => ["listing photo", u])]),
    ...services.map((s) => ["service photo", s.photoUrl]),
    ...ads.map((a) => ["ad image", a.imageUrl]),
  ];

  const keys = new Map(); // key -> where it came from
  const localFiles = new Set();
  const external = [];
  for (const [source, value] of stored) {
    const c = classifyStoredValue(value);
    if (!c) continue;
    if (c.kind === "key") keys.set(c.key, source);
    else if (c.kind === "local") localFiles.add(c.key);
    else external.push(c.value);
  }

  // The only prefix sweeps: the account's two trust-document folders. A file in them
  // that another account's row names is still kept (see purgeAccount).
  const folders = [`documents/${userId}/`, ...phoneForms(phone).map(preRegistrationFolder)];
  for (const folder of folders) {
    for (const key of await storage.listKeys(folder)) if (!keys.has(key)) keys.set(key, "documents sweep");
  }

  return {
    keys,
    localFiles,
    external,
    foldersListed: folders.length,
    counts: { listings: listings.length, services: services.length, ads: ads.length, roles: roles.length, companyDocuments: companyDocuments.length },
  };
}

async function purgeAccount(userId, { storage = defaultStorage, now = new Date(), dryRun = true } = {}) {
  const due = await prisma.user.findFirst({
    where: { id: userId, anonymizedAt: null, isAdmin: false, deletionRequestedAt: { not: null }, deletionScheduledFor: { lte: now } },
    select: { id: true, name: true, phone: true },
  });
  if (!due) return { userId, status: "not-due" };

  let plan;
  try {
    plan = await planFiles(userId, due.phone, storage);
  } catch (err) {
    // Most likely the storage listing was refused (the IAM user needs s3:ListBucket
    // on the bucket). Nothing has been touched; this account is retried next run.
    const code = err?.name || err?.message || String(err);
    return { userId, status: "skipped", reason: `Could not list the account's stored files (${code}); the account was left untouched.` };
  }

  // Which keys may we delete? Anything under the account's OWN prefix
  // (<folder>/<userId>/) always. Anything else (an older layout, or a
  // pre-registration document under documents/pending-<hash>/) only when no
  // other account's row names it.
  const toDelete = [];
  const keptShared = [];
  for (const [key, source] of plan.keys) {
    const own = key.startsWith(ownerPrefixOf(key, userId));
    if (own || !(await referencedByAnotherAccount(prisma, key, userId))) toDelete.push({ key, source });
    else keptShared.push(key);
  }

  const report = {
    userId,
    counts: plan.counts,
    documentFoldersListed: plan.foldersListed,
    filesToDelete: toDelete.map((f) => f.key),
    filesKeptBecauseShared: keptShared,
    externalImagesLeftAlone: plan.external.length,
  };
  // In a dry run the counts say what WOULD be deleted or renamed.
  if (dryRun) return { ...report, ...(await erasePersonalTraces(prisma, due, { apply: false })), status: "dry-run" };

  // 1. Files first. Any failure leaves the database untouched, so the account is
  //    retried whole on the next run.
  const failures = [];
  for (const { key } of toDelete) {
    try {
      await storage.deleteKey(key);
    } catch (err) {
      failures.push({ key, error: err?.name || err?.message || String(err) });
    }
  }
  for (const key of plan.localFiles) {
    try {
      await storage.deleteLocalFile(key);
    } catch (err) {
      failures.push({ key, error: err?.name || err?.message || String(err) });
    }
  }
  if (failures.length > 0) {
    return { ...report, status: "skipped", reason: "Some files could not be deleted from storage; the account was left untouched and will be retried.", failures };
  }

  // 2. Database, all or nothing.
  const NOT_DUE = Symbol("not-due");
  let traces;
  try {
    const result = await prisma.$transaction(
      async (tx) => {
        // Lock the row and re-check it is still due: a second purge run, or a
        // cancellation, must not interleave with this one.
        const locked = await tx.$queryRaw`
          SELECT id, name, phone FROM users
          WHERE id = ${userId} AND "anonymizedAt" IS NULL AND "isAdmin" = false
            AND "deletionRequestedAt" IS NOT NULL AND "deletionScheduledFor" <= ${now}
          FOR UPDATE`;
        if (locked.length === 0) throw NOT_DUE;

        const deleted = {};
        // First: it needs the real name, phone and roles, which go below.
        traces = await erasePersonalTraces(tx, locked[0], { apply: true });
        deleted.savedListings = (await tx.savedListing.deleteMany({ where: { userId } })).count;
        // Cascades to the listing's shared details, rooms and EVERY user's saved
        // rows for it; conversations about it just lose the link (ON DELETE SET NULL).
        deleted.listings = (await tx.listing.deleteMany({ where: { landlordId: userId } })).count;
        deleted.services = (await tx.serviceListing.deleteMany({ where: { providerId: userId } })).count;
        deleted.ads = (await tx.advertisement.deleteMany({ where: { advertiserId: userId } })).count;
        deleted.feedback = (await tx.feedback.deleteMany({ where: { userId } })).count;
        deleted.roles = (await tx.userRole.deleteMany({ where: { userId } })).count;
        deleted.companyDocuments = (await tx.userDocument.deleteMany({ where: { userId } })).count;
        deleted.tokens =
          (await tx.otpCode.deleteMany({ where: { userId } })).count +
          (await tx.emailVerificationToken.deleteMany({ where: { userId } })).count +
          (await tx.passwordResetToken.deleteMany({ where: { userId } })).count +
          (await tx.refreshToken.deleteMany({ where: { userId } })).count;
        // The paid-access record goes; the PAYMENTS that bought it are financial records and stay.
        deleted.subscription = (await tx.subscription.deleteMany({ where: { userId } })).count;
        deleted.complaintsUnlinked = (await tx.complaintTicket.updateMany({ where: { userId }, data: { userId: null } })).count;

        // A conversation is only deleted when nobody is left on the other side;
        // otherwise it stays, with this account shown as "Deleted user".
        deleted.conversations = (
          await tx.conversation.deleteMany({
            where: {
              OR: [
                { participantAId: userId, participantB: { anonymizedAt: { not: null } } },
                { participantBId: userId, participantA: { anonymizedAt: { not: null } } },
              ],
            },
          })
        ).count;

        await tx.user.update({ where: { id: userId }, data: tombstoneData(userId, now) });
        return deleted;
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    return { ...report, ...traces, status: "purged", deleted: result };
  } catch (err) {
    if (err === NOT_DUE) return { ...report, status: "not-due", reason: "No longer due (already purged, or cancelled)." };
    return { ...report, status: "skipped", reason: `Database step failed and was rolled back: ${err?.message?.split("\n").pop() || err}` };
  }
}

// Runs the purge for every account that is due at `now`. Dry-run unless told
// otherwise. One failing account never stops the others.
async function purgeDueAccounts({ now = new Date(), dryRun = true, limit = 50, userId, storage = defaultStorage } = {}) {
  const due = await prisma.user.findMany({
    where: {
      anonymizedAt: null,
      isAdmin: false,
      deletionRequestedAt: { not: null },
      deletionScheduledFor: { lte: now },
      ...(userId ? { id: userId } : {}),
    },
    orderBy: { deletionScheduledFor: "asc" },
    take: limit,
    select: { id: true },
  });

  const results = [];
  for (const { id } of due) results.push(await purgeAccount(id, { storage, now, dryRun }));

  const count = (s) => results.filter((r) => r.status === s).length;
  return {
    now: now.toISOString(),
    dryRun,
    storage: storage.label ? storage.label() : "custom",
    due: due.length,
    purged: count("purged"),
    skipped: count("skipped"),
    wouldPurge: count("dry-run"),
    results,
  };
}

// A user changed their phone number: remove what the OLD number left in the signup upload
// folder (documents/pending-<sha256 of the old phone>/), which nothing records once the number
// is replaced, so the purge could never sweep it later. Best effort by design: the database
// cleanup that runs with the phone change matters more, so this NEVER throws. A failure
// (S3 error, a refused delete, a timeout) is logged and the phone change still stands.
//
// Files a role or company paper still points at are KEPT: a document uploaded at signup is
// stored under that folder and may be the one an admin is about to review. Those are removed
// by the purge through the key stored on the row, exactly as before.
//
// Returns { deleted, kept, failed } (for tests and logs); never the phone or the keys.
const SIGNUP_FOLDER_TIMEOUT_MS = 10000;
async function removeOldSignupDocuments(oldPhone, { storage = defaultStorage, timeoutMs = SIGNUP_FOLDER_TIMEOUT_MS } = {}) {
  const result = { deleted: 0, kept: 0, failed: 0 };
  const work = (async () => {
    for (const folder of phoneForms(oldPhone).map(preRegistrationFolder)) {
      const keys = await storage.listKeys(folder);
      if (keys.length === 0) continue;
      const [roleRefs, companyRefs] = await Promise.all([
        prisma.userRole.findMany({ where: { documentUrl: { startsWith: folder } }, select: { documentUrl: true } }),
        prisma.userDocument.findMany({ where: { documentUrl: { startsWith: folder } }, select: { documentUrl: true } }),
      ]);
      const inUse = new Set([...roleRefs, ...companyRefs].map((r) => r.documentUrl));
      for (const key of keys) {
        if (inUse.has(key)) {
          result.kept += 1;
          continue;
        }
        try {
          await storage.deleteKey(key);
          result.deleted += 1;
        } catch (err) {
          result.failed += 1;
          console.error(`[phone-change] Couldn't delete a leftover signup file: ${err?.name || err}`);
        }
      }
    }
  })();
  let timer;
  try {
    await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
      }),
    ]);
  } catch (err) {
    work.catch(() => {}); // a late failure after the timeout is not an unhandled rejection
    result.failed += 1;
    console.error(`[phone-change] Couldn't clean up the old signup folder: ${err?.name && err.name !== "Error" ? err.name : err?.message || err}`);
  } finally {
    clearTimeout(timer);
  }
  return result;
}

module.exports = { purgeDueAccounts, purgeAccount, tombstoneData, defaultStorage, removeOldSignupDocuments };
