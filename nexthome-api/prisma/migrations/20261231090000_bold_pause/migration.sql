-- Bold pause (client, 2026-12-31): Bold time does not run while an ad is hidden. Additive and nullable;
-- no backfill (production had no Bold listings, visible or hidden, when this was written).
ALTER TABLE "listings" ADD COLUMN "boldPausedSeconds" INTEGER;
