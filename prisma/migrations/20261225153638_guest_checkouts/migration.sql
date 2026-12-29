-- CreateEnum
CREATE TYPE "GuestCheckoutStatus" AS ENUM ('PENDING', 'COMPLETED', 'EXPIRED', 'UNAPPLIED');

-- CreateTable
CREATE TABLE "guest_checkouts" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "plan_price_id" TEXT,
    "coupon_id" TEXT,
    "end_user_id" TEXT,
    "provider" TEXT NOT NULL,
    "provider_session_id" TEXT,
    "payment_mode" "PaymentMode" NOT NULL,
    "currency" TEXT NOT NULL,
    "unit_amount" INTEGER NOT NULL,
    "discount_amount" INTEGER NOT NULL DEFAULT 0,
    "charge_amount" INTEGER NOT NULL,
    "success_url" TEXT NOT NULL,
    "cancel_url" TEXT NOT NULL,
    "buyer_country" TEXT,
    "buyer_country_source" TEXT,
    "status" "GuestCheckoutStatus" NOT NULL DEFAULT 'PENDING',
    "unapplied_reason" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "guest_checkouts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "guest_checkouts_status_expires_at_idx" ON "guest_checkouts"("status", "expires_at");

-- CreateIndex
CREATE INDEX "guest_checkouts_coupon_id_status_idx" ON "guest_checkouts"("coupon_id", "status");

-- CreateIndex
CREATE INDEX "guest_checkouts_plan_id_idx" ON "guest_checkouts"("plan_id");

-- CreateIndex
CREATE INDEX "guest_checkouts_plan_price_id_idx" ON "guest_checkouts"("plan_price_id");

-- CreateIndex
CREATE INDEX "guest_checkouts_end_user_id_idx" ON "guest_checkouts"("end_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "guest_checkouts_application_id_provider_provider_session_id_key" ON "guest_checkouts"("application_id", "provider", "provider_session_id");

-- AddForeignKey
ALTER TABLE "guest_checkouts" ADD CONSTRAINT "guest_checkouts_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_checkouts" ADD CONSTRAINT "guest_checkouts_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_checkouts" ADD CONSTRAINT "guest_checkouts_plan_price_id_fkey" FOREIGN KEY ("plan_price_id") REFERENCES "plan_prices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_checkouts" ADD CONSTRAINT "guest_checkouts_coupon_id_fkey" FOREIGN KEY ("coupon_id") REFERENCES "coupons"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guest_checkouts" ADD CONSTRAINT "guest_checkouts_end_user_id_fkey" FOREIGN KEY ("end_user_id") REFERENCES "end_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
