-- CreateEnum
CREATE TYPE "CurriculumResourceType" AS ENUM ('guide', 'workbook');

-- CreateEnum
CREATE TYPE "CurriculumResourceStatus" AS ENUM ('draft', 'submitted', 'approved', 'rejected', 'published');

-- CreateEnum
CREATE TYPE "CurriculumResourceEvent" AS ENUM ('created', 'updated', 'submitted', 'approved', 'rejected', 'published', 'unpublished', 'archived', 'restored');

-- CreateTable
CREATE TABLE "CurriculumResource" (
    "id" TEXT NOT NULL,
    "type" "CurriculumResourceType" NOT NULL,
    "unitId" VARCHAR(40) NOT NULL,
    "organizationId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "content" JSONB NOT NULL,
    "status" "CurriculumResourceStatus" NOT NULL DEFAULT 'draft',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "rejectedById" TEXT,
    "rejectedAt" TIMESTAMP(3),
    "rejectionReason" VARCHAR(2000),
    "publishedById" TEXT,
    "publishedAt" TIMESTAMP(3),

    CONSTRAINT "CurriculumResource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CurriculumResourceRevision" (
    "id" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "status" "CurriculumResourceStatus" NOT NULL,
    "event" "CurriculumResourceEvent" NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "content" JSONB NOT NULL,
    "actorId" TEXT NOT NULL,
    "feedback" VARCHAR(2000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CurriculumResourceRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CurriculumResourceEventRecord" (
    "id" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "event" "CurriculumResourceEvent" NOT NULL,
    "fromStatus" "CurriculumResourceStatus",
    "toStatus" "CurriculumResourceStatus" NOT NULL,
    "actorId" TEXT NOT NULL,
    "feedback" VARCHAR(2000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CurriculumResourceEventRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformManagerAssignment" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "assignedById" TEXT NOT NULL,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "PlatformManagerAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CurriculumResource_organizationId_status_updatedAt_idx" ON "CurriculumResource"("organizationId", "status", "updatedAt" DESC);

-- CreateIndex
CREATE INDEX "CurriculumResource_ownerId_updatedAt_idx" ON "CurriculumResource"("ownerId", "updatedAt" DESC);

-- CreateIndex
CREATE INDEX "CurriculumResource_unitId_idx" ON "CurriculumResource"("unitId");

-- CreateIndex
CREATE UNIQUE INDEX "CurriculumResource_id_organizationId_key" ON "CurriculumResource"("id", "organizationId");

-- CreateIndex
CREATE INDEX "CurriculumResourceRevision_resourceId_createdAt_idx" ON "CurriculumResourceRevision"("resourceId", "createdAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "CurriculumResourceRevision_resourceId_number_key" ON "CurriculumResourceRevision"("resourceId", "number");

-- CreateIndex
CREATE INDEX "CurriculumResourceEventRecord_resourceId_createdAt_idx" ON "CurriculumResourceEventRecord"("resourceId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "CurriculumResourceEventRecord_organizationId_createdAt_idx" ON "CurriculumResourceEventRecord"("organizationId", "createdAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "PlatformManagerAssignment_userId_key" ON "PlatformManagerAssignment"("userId");

-- CreateIndex
CREATE INDEX "PlatformManagerAssignment_revokedAt_idx" ON "PlatformManagerAssignment"("revokedAt");

-- AddForeignKey
ALTER TABLE "CurriculumResource" ADD CONSTRAINT "CurriculumResource_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CurriculumResource" ADD CONSTRAINT "CurriculumResource_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CurriculumResource" ADD CONSTRAINT "CurriculumResource_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CurriculumResource" ADD CONSTRAINT "CurriculumResource_rejectedById_fkey" FOREIGN KEY ("rejectedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CurriculumResource" ADD CONSTRAINT "CurriculumResource_publishedById_fkey" FOREIGN KEY ("publishedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CurriculumResourceRevision" ADD CONSTRAINT "CurriculumResourceRevision_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES "CurriculumResource"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CurriculumResourceRevision" ADD CONSTRAINT "CurriculumResourceRevision_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CurriculumResourceEventRecord" ADD CONSTRAINT "CurriculumResourceEventRecord_resourceId_fkey" FOREIGN KEY ("resourceId") REFERENCES "CurriculumResource"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CurriculumResourceEventRecord" ADD CONSTRAINT "CurriculumResourceEventRecord_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CurriculumResourceEventRecord" ADD CONSTRAINT "CurriculumResourceEventRecord_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformManagerAssignment" ADD CONSTRAINT "PlatformManagerAssignment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformManagerAssignment" ADD CONSTRAINT "PlatformManagerAssignment_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

