-- Audit entries get a nullable link to the ONE account they are about, so the account
-- purge can find them by id instead of by the name in the title (which misses anything
-- written under an old name). Additive: nothing existing changes shape.

-- AlterTable
ALTER TABLE "audit_log_entries" ADD COLUMN "userId" TEXT;

-- CreateIndex
CREATE INDEX "audit_log_entries_userId_idx" ON "audit_log_entries"("userId");

-- AddForeignKey
ALTER TABLE "audit_log_entries" ADD CONSTRAINT "audit_log_entries_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- BACKFILL. Only entries whose own text carries an account id are linked; everything else
-- stays NULL on purpose (a name is not an identity: names change and are shared).
--
-- 1. "Listed user conversations" is written as 'User <account id>'.
UPDATE "audit_log_entries" AS a
SET "userId" = u."id"
FROM "users" AS u
WHERE a."userId" IS NULL
  AND a."action" = 'Listed user conversations'
  AND a."itemTitle" = 'User ' || u."id";

-- 2. A rejection that cleared a document wrote '... (cleared document: documents/<account id>/...)'.
--    A role's document can only be a key under the role owner's own id (routes/trust.routes.js
--    refuses any other), so that id is the person the rejection was about. Signup uploads
--    ('documents/pending-<hash of phone>/...') carry no id and are left NULL.
UPDATE "audit_log_entries" AS a
SET "userId" = u."id"
FROM "users" AS u
WHERE a."userId" IS NULL
  AND a."action" = 'Rejected user role'
  AND substring(a."itemTitle" from '\(cleared document: documents/([^/]+)/') = u."id";
