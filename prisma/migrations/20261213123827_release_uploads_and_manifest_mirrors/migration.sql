-- CreateEnum
CREATE TYPE "ReleaseUploadStorage" AS ENUM ('MANAGED', 'OWN');

-- CreateEnum
CREATE TYPE "ReleaseUploadStatus" AS ENUM ('ISSUED', 'PENDING', 'VERIFIED', 'FAILED');

-- CreateTable
CREATE TABLE "release_uploads" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "storage" "ReleaseUploadStorage" NOT NULL,
    "upload_url" TEXT NOT NULL,
    "object_url" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "sha512" TEXT NOT NULL,
    "status" "ReleaseUploadStatus" NOT NULL DEFAULT 'ISSUED',
    "failure" TEXT,
    "publish_when_verified" BOOLEAN NOT NULL DEFAULT false,
    "release_id" TEXT,
    "claimed_until" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "release_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "release_manifest_mirrors" (
    "application_id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "written_at" TIMESTAMP(3),
    "out_of_date" BOOLEAN NOT NULL DEFAULT false,
    "error" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "release_manifest_mirrors_pkey" PRIMARY KEY ("application_id","channel","platform")
);

-- CreateIndex
CREATE UNIQUE INDEX "release_uploads_release_id_key" ON "release_uploads"("release_id");

-- CreateIndex
CREATE INDEX "release_uploads_application_id_storage_idx" ON "release_uploads"("application_id", "storage");

-- CreateIndex
CREATE INDEX "release_uploads_status_expires_at_idx" ON "release_uploads"("status", "expires_at");
