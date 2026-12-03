-- Retention watermark of the sync change feed (sync-contract.md §5, phase-2-completion-audit.md).
-- CreateTable
CREATE TABLE "SyncFeedState" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "prunedThroughSeq" BIGINT NOT NULL DEFAULT 0,
    "prunedAt" TIMESTAMP(3),

    CONSTRAINT "SyncFeedState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SyncChange_at_idx" ON "SyncChange"("at");
