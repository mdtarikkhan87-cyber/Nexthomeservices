-- Account deletion (soft delete with a grace period): when a deletion was requested,
-- when the purge is due, and when the account was anonymised.
ALTER TABLE "users" ADD COLUMN "deletionRequestedAt" TIMESTAMP(3),
ADD COLUMN "deletionScheduledFor" TIMESTAMP(3),
ADD COLUMN "anonymizedAt" TIMESTAMP(3);

CREATE INDEX "users_deletionScheduledFor_idx" ON "users"("deletionScheduledFor");

-- Owner-controlled visibility for services and ads, like listings.isPublished.
ALTER TABLE "service_listings" ADD COLUMN "isPublished" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "advertisements" ADD COLUMN "isPublished" BOOLEAN NOT NULL DEFAULT true;
