-- CreateTable
CREATE TABLE "releases" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'latest',
    "platform" TEXT NOT NULL,
    "arch" TEXT NOT NULL,
    "artifact_url" TEXT NOT NULL,
    "sha512" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "release_date" TIMESTAMP(3) NOT NULL,
    "notes" TEXT,
    "entitlement_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "releases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "release_storage" (
    "application_id" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "credentials_ciphertext" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "release_storage_pkey" PRIMARY KEY ("application_id")
);

-- CreateIndex
CREATE INDEX "releases_application_id_channel_platform_release_date_idx" ON "releases"("application_id", "channel", "platform", "release_date");

-- CreateIndex
CREATE UNIQUE INDEX "releases_application_id_channel_platform_arch_version_key" ON "releases"("application_id", "channel", "platform", "arch", "version");

-- AddForeignKey
ALTER TABLE "releases" ADD CONSTRAINT "releases_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release_storage" ADD CONSTRAINT "release_storage_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
