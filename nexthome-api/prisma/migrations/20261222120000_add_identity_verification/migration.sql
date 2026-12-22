-- Verification Check (Terms 5.12.4): the date of birth an individual enters (the admin
-- compares it with their photo ID), whether the account is an individual or a company,
-- and the company's name. All additive: existing accounts become "individual" with no
-- date of birth, and every existing row stays valid.
CREATE TYPE "AccountType" AS ENUM ('individual', 'company');

ALTER TABLE "users" ADD COLUMN     "accountType" "AccountType" NOT NULL DEFAULT 'individual',
ADD COLUMN     "companyName" TEXT,
ADD COLUMN     "dateOfBirth" DATE;

-- A company registration's CAC certificate and proof of address (one per kind). The
-- representative's government ID is the existing user_roles.documentUrl.
CREATE TYPE "UserDocumentKind" AS ENUM ('cac_certificate', 'proof_of_address');

CREATE TABLE "user_documents" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "UserDocumentKind" NOT NULL,
    "documentUrl" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_documents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "user_documents_userId_kind_key" ON "user_documents"("userId", "kind");

ALTER TABLE "user_documents" ADD CONSTRAINT "user_documents_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
