-- AlterTable
ALTER TABLE "licenses" ADD COLUMN     "batch_id" TEXT,
ADD COLUMN     "batch_label" TEXT;

-- CreateIndex
CREATE INDEX "licenses_application_id_batch_id_idx" ON "licenses"("application_id", "batch_id");
