-- AlterTable
ALTER TABLE "plans" ADD COLUMN     "requires_plan_id" TEXT;

-- AddForeignKey
ALTER TABLE "plans" ADD CONSTRAINT "plans_requires_plan_id_fkey" FOREIGN KEY ("requires_plan_id") REFERENCES "plans"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
