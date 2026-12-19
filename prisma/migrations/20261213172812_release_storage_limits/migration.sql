-- CreateTable
CREATE TABLE "release_storage_limits" (
    "application_id" TEXT NOT NULL,
    "max_bytes" BIGINT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "release_storage_limits_pkey" PRIMARY KEY ("application_id")
);

-- AddForeignKey
ALTER TABLE "release_storage_limits" ADD CONSTRAINT "release_storage_limits_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
