-- CreateTable
CREATE TABLE "license_key_copies" (
    "license_id" TEXT NOT NULL,
    "ciphertext" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "license_key_copies_pkey" PRIMARY KEY ("license_id")
);

-- AddForeignKey
ALTER TABLE "license_key_copies" ADD CONSTRAINT "license_key_copies_license_id_fkey" FOREIGN KEY ("license_id") REFERENCES "licenses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
