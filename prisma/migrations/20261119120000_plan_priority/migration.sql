ALTER TABLE "plans" ADD COLUMN "priority" INTEGER;

CREATE UNIQUE INDEX "plans_application_id_priority_key" ON "plans"("application_id", "priority");
