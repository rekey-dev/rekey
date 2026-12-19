/*
  Warnings:

  - A unique constraint covering the columns `[application_id,channel,platform,arch,version,format]` on the table `releases` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateEnum
CREATE TYPE "ReleaseStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "ReleaseDownloadAccess" AS ENUM ('LICENSE', 'PUBLIC');

-- DropIndex
DROP INDEX "releases_application_id_channel_platform_arch_version_key";

-- AlterTable
ALTER TABLE "applications" ADD COLUMN     "release_download_access" "ReleaseDownloadAccess" NOT NULL DEFAULT 'LICENSE';

-- AlterTable
ALTER TABLE "releases" ADD COLUMN     "format" TEXT NOT NULL DEFAULT 'other',
ADD COLUMN     "minimum_version" TEXT,
ADD COLUMN     "published_at" TIMESTAMP(3),
ADD COLUMN     "status" "ReleaseStatus" NOT NULL DEFAULT 'PUBLISHED';

-- Releases registered before this migration: published when they were
-- registered, and the installer kind read from the artefact's file name.
UPDATE "releases" SET "published_at" = "created_at";

UPDATE "releases" AS r SET "format" = CASE
    WHEN f.name LIKE '%.tar.gz' THEN 'tar.gz'
    WHEN f.extension IN ('exe', 'msi', 'dmg', 'zip', 'pkg', 'appimage', 'deb', 'rpm', 'apk', 'aab') THEN f.extension
    ELSE 'other'
END
FROM (
    SELECT "id", n.name, substring(n.name from '\.([a-z0-9]+)$') AS extension
    FROM "releases", LATERAL (SELECT lower(split_part(split_part("artifact_url", '?', 1), '#', 1)) AS name) AS n
) AS f
WHERE f."id" = r."id";

-- CreateIndex
CREATE UNIQUE INDEX "releases_app_channel_platform_arch_version_format_key" ON "releases"("application_id", "channel", "platform", "arch", "version", "format");
