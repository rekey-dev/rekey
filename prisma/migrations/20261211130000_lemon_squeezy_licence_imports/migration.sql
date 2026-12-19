-- CreateTable
CREATE TABLE "lemon_squeezy_import_runs" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ready',
    "started_by" TEXT NOT NULL,
    "store_id" INTEGER,
    "counts" JSONB NOT NULL DEFAULT '{}',
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "lemon_squeezy_import_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lemon_squeezy_import_items" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "key_prefix" TEXT NOT NULL,
    "email" TEXT,
    "outcome" TEXT NOT NULL,
    "end_user_id" TEXT,
    "license_id" TEXT,
    "detail" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "lemon_squeezy_import_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "lemon_squeezy_import_runs_application_id_created_at_idx" ON "lemon_squeezy_import_runs"("application_id", "created_at");

-- CreateIndex
CREATE INDEX "lemon_squeezy_import_items_run_id_outcome_idx" ON "lemon_squeezy_import_items"("run_id", "outcome");

-- CreateIndex
CREATE INDEX "lemon_squeezy_import_items_application_id_end_user_id_idx" ON "lemon_squeezy_import_items"("application_id", "end_user_id");

-- AddForeignKey
ALTER TABLE "lemon_squeezy_import_runs" ADD CONSTRAINT "lemon_squeezy_import_runs_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lemon_squeezy_import_items" ADD CONSTRAINT "lemon_squeezy_import_items_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "lemon_squeezy_import_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

