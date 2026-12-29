-- AlterTable
ALTER TABLE "licenses" ADD COLUMN     "updates_until" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "plans" ADD COLUMN     "license_update_days" INTEGER;
