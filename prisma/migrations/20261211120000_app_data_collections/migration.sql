-- AlterTable
ALTER TABLE "applications" ADD COLUMN     "app_data_enabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "app_data_collections" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "description" TEXT,
    "json_schema" JSONB NOT NULL,
    "owner_scope" TEXT NOT NULL,
    "access_preset" TEXT NOT NULL,
    "indexed_fields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "app_data_collections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_data_documents" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "collection_id" TEXT NOT NULL,
    "end_user_id" TEXT,
    "organization_id" TEXT,
    "data" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "app_data_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "app_data_collections_application_id_key_key" ON "app_data_collections"("application_id", "key");

-- CreateIndex
CREATE INDEX "app_data_docs_app_idx" ON "app_data_documents"("application_id");

-- CreateIndex
CREATE INDEX "app_data_docs_sync_idx" ON "app_data_documents"("collection_id", "updated_at", "id");

-- CreateIndex
CREATE INDEX "app_data_docs_user_sync_idx" ON "app_data_documents"("collection_id", "end_user_id", "updated_at");

-- CreateIndex
CREATE INDEX "app_data_docs_org_sync_idx" ON "app_data_documents"("collection_id", "organization_id", "updated_at");

-- CreateIndex
CREATE INDEX "app_data_docs_end_user_idx" ON "app_data_documents"("end_user_id");

-- CreateIndex
CREATE INDEX "app_data_docs_org_idx" ON "app_data_documents"("organization_id");

-- AddForeignKey
ALTER TABLE "app_data_collections" ADD CONSTRAINT "app_data_collections_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_data_documents" ADD CONSTRAINT "app_data_documents_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_data_documents" ADD CONSTRAINT "app_data_documents_collection_id_fkey" FOREIGN KEY ("collection_id") REFERENCES "app_data_collections"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_data_documents" ADD CONSTRAINT "app_data_documents_end_user_id_fkey" FOREIGN KEY ("end_user_id") REFERENCES "end_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_data_documents" ADD CONSTRAINT "app_data_documents_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
