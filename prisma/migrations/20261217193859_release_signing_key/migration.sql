-- CreateEnum
CREATE TYPE "ReleaseSigningKeyFormat" AS ENUM ('MINISIGN');

-- AlterTable
ALTER TABLE "release_uploads" ADD COLUMN     "blake2b512" TEXT,
ADD COLUMN     "checked_legacy_signature" TEXT;

-- CreateTable
CREATE TABLE "release_signing_keys" (
    "application_id" TEXT NOT NULL,
    "format" "ReleaseSigningKeyFormat" NOT NULL,
    "public_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "release_signing_keys_pkey" PRIMARY KEY ("application_id")
);

-- AddForeignKey
ALTER TABLE "release_signing_keys" ADD CONSTRAINT "release_signing_keys_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
