-- Message retention (Terms 4.9): messages are ARCHIVED after 60 days, not deleted. An
-- archived message is hidden from the two people in the conversation and stays readable
-- by an admin. Additive and nullable: every existing message stays visible (archivedAt
-- NULL) until scripts/archive-old-messages.js is run.
ALTER TABLE "messages" ADD COLUMN "archivedAt" TIMESTAMP(3);

-- For the archive script's "not archived yet, older than the cutoff" lookup.
CREATE INDEX "messages_archivedAt_createdAt_idx" ON "messages"("archivedAt", "createdAt");
