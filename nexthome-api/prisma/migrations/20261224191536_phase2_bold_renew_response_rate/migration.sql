-- AlterTable
ALTER TABLE "listings" ADD COLUMN     "boldUntil" TIMESTAMP(3),
ADD COLUMN     "renewedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "listingId" TEXT;

-- CreateIndex
CREATE INDEX "conversations_listingId_idx" ON "conversations"("listingId");
