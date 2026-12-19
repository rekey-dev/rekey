-- AlterEnum
ALTER TYPE "ReleaseUploadStatus" ADD VALUE 'DISCARDING';

-- AlterTable
ALTER TABLE "release_storage" ADD COLUMN     "uploaded_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "release_uploads" ADD COLUMN     "check_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "discard_after" TIMESTAMP(3),
ADD COLUMN     "discard_attempts" INTEGER NOT NULL DEFAULT 0;
