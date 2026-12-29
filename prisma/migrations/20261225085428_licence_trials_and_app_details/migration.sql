-- AlterTable
ALTER TABLE "license_activations" ADD COLUMN     "app_version" TEXT,
ADD COLUMN     "os" TEXT;

-- AlterTable
ALTER TABLE "plans" ADD COLUMN     "license_trial_days" INTEGER;

-- CreateTable
CREATE TABLE "license_trials" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "label" TEXT,
    "ip_hash" TEXT,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "license_trials_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "license_trials_application_id_started_at_idx" ON "license_trials"("application_id", "started_at");

-- CreateIndex
CREATE INDEX "license_trials_application_id_ip_hash_started_at_idx" ON "license_trials"("application_id", "ip_hash", "started_at");

-- CreateIndex
CREATE INDEX "license_trials_plan_id_idx" ON "license_trials"("plan_id");

-- CreateIndex
CREATE UNIQUE INDEX "license_trials_application_id_fingerprint_key" ON "license_trials"("application_id", "fingerprint");

-- AddForeignKey
ALTER TABLE "license_trials" ADD CONSTRAINT "license_trials_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "license_trials" ADD CONSTRAINT "license_trials_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;
