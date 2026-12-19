-- CreateTable
CREATE TABLE "license_file_key_sets" (
    "id" TEXT NOT NULL,
    "kid" TEXT NOT NULL,
    "ed25519_public_key" TEXT NOT NULL,
    "ml_dsa_65_public_key" TEXT NOT NULL,
    "private_keys_ciphertext" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rotated_at" TIMESTAMP(3),

    CONSTRAINT "license_file_key_sets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "license_file_key_sets_kid_key" ON "license_file_key_sets"("kid");

-- CreateIndex
CREATE INDEX "license_file_key_sets_rotated_at_created_at_idx" ON "license_file_key_sets"("rotated_at", "created_at");
