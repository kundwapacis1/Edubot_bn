-- Phase 7 (WP7-9, D7-8 (a), W9-4): the run outcome a learner may attach to one immutable hand-in version.
-- Additive only: a new table; no existing table, column or row is changed, and nothing is backfilled (every existing
-- hand-in simply has no outcome).

-- CreateTable
CREATE TABLE "SubmissionOutcome" (
    "versionId" TEXT NOT NULL,
    "document" JSONB NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "projectFingerprint" VARCHAR(16) NOT NULL,
    "matches" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubmissionOutcome_pkey" PRIMARY KEY ("versionId")
);

-- AddForeignKey
ALTER TABLE "SubmissionOutcome" ADD CONSTRAINT "SubmissionOutcome_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "ProjectVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;
