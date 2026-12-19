-- CreateEnum
CREATE TYPE "ReferralProgramStatus" AS ENUM ('ACTIVE', 'PAUSED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "ReferralCommissionKind" AS ENUM ('PERCENT', 'FLAT');

-- CreateEnum
CREATE TYPE "ReferralCommissionScope" AS ENUM ('FIRST_PAYMENT', 'RECURRING');

-- CreateEnum
CREATE TYPE "ReferralAttributionModel" AS ENUM ('FIRST_TOUCH', 'LAST_TOUCH');

-- CreateEnum
CREATE TYPE "ReferralPartnerStatus" AS ENUM ('PENDING', 'APPROVED', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "ReferralAttributionSource" AS ENUM ('LINK', 'CODE', 'API');

-- CreateEnum
CREATE TYPE "ReferralAttributionStatus" AS ENUM ('ACTIVE', 'IN_REVIEW', 'REJECTED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "CommissionEntryKind" AS ENUM ('ACCRUAL', 'REVERSAL', 'ADJUSTMENT', 'PAYOUT');

-- CreateEnum
CREATE TYPE "ReferralPayoutStatus" AS ENUM ('RECORDED', 'VOIDED');

-- CreateTable
CREATE TABLE "referral_programs" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "ReferralProgramStatus" NOT NULL DEFAULT 'ACTIVE',
    "commission_kind" "ReferralCommissionKind" NOT NULL,
    "basis_points" INTEGER,
    "applies_to" "ReferralCommissionScope" NOT NULL,
    "max_commissioned_payments" INTEGER,
    "commission_months" INTEGER,
    "attribution_model" "ReferralAttributionModel" NOT NULL DEFAULT 'FIRST_TOUCH',
    "attribution_window_days" INTEGER NOT NULL DEFAULT 60,
    "conversion_window_days" INTEGER,
    "hold_days" INTEGER NOT NULL DEFAULT 30,
    "plan_slugs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "partner_approval" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "referral_programs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "referral_program_amounts" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "program_id" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,

    CONSTRAINT "referral_program_amounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "referral_partners" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "program_id" TEXT NOT NULL,
    "end_user_id" TEXT,
    "status" "ReferralPartnerStatus" NOT NULL DEFAULT 'PENDING',
    "basis_points" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "referral_partners_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "referral_codes" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "partner_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "disabled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "referral_attributions" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "program_id" TEXT NOT NULL,
    "partner_id" TEXT NOT NULL,
    "code_id" TEXT,
    "referee_end_user_id" TEXT NOT NULL,
    "source" "ReferralAttributionSource" NOT NULL,
    "status" "ReferralAttributionStatus" NOT NULL,
    "reason" TEXT,
    "clicked_at" TIMESTAMP(3),
    "attributed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "first_paid_at" TIMESTAMP(3),
    "commissioned_payments" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "referral_attributions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commission_entries" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "partner_id" TEXT NOT NULL,
    "attribution_id" TEXT,
    "kind" "CommissionEntryKind" NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "payment_id" TEXT,
    "refund_id" TEXT,
    "payout_id" TEXT,
    "dedupe_key" TEXT NOT NULL,
    "available_at" TIMESTAMP(3) NOT NULL,
    "note" TEXT,
    "actor_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commission_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "referral_payouts" (
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "partner_id" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "external_reference" TEXT,
    "status" "ReferralPayoutStatus" NOT NULL DEFAULT 'RECORDED',
    "recorded_by" TEXT NOT NULL,
    "voided_by" TEXT,
    "voided_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_payouts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "referral_programs_application_id_idx" ON "referral_programs"("application_id");

-- CreateIndex
CREATE UNIQUE INDEX "referral_programs_application_id_key_key" ON "referral_programs"("application_id", "key");

-- CreateIndex
CREATE INDEX "referral_program_amounts_application_id_idx" ON "referral_program_amounts"("application_id");

-- CreateIndex
CREATE UNIQUE INDEX "referral_program_amounts_program_id_currency_key" ON "referral_program_amounts"("program_id", "currency");

-- CreateIndex
CREATE INDEX "referral_partners_application_id_status_idx" ON "referral_partners"("application_id", "status");

-- CreateIndex
CREATE INDEX "referral_partners_end_user_id_idx" ON "referral_partners"("end_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "referral_partners_program_id_end_user_id_key" ON "referral_partners"("program_id", "end_user_id");

-- CreateIndex
CREATE INDEX "referral_codes_partner_id_idx" ON "referral_codes"("partner_id");

-- CreateIndex
CREATE UNIQUE INDEX "referral_codes_application_id_code_key" ON "referral_codes"("application_id", "code");

-- CreateIndex
CREATE INDEX "referral_attributions_application_id_referee_end_user_id_idx" ON "referral_attributions"("application_id", "referee_end_user_id");

-- CreateIndex
CREATE INDEX "referral_attributions_partner_id_attributed_at_idx" ON "referral_attributions"("partner_id", "attributed_at");

-- CreateIndex
CREATE INDEX "referral_attributions_application_id_status_idx" ON "referral_attributions"("application_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "referral_attributions_program_id_referee_end_user_id_key" ON "referral_attributions"("program_id", "referee_end_user_id");

-- CreateIndex
CREATE INDEX "commission_entries_partner_id_currency_available_at_idx" ON "commission_entries"("partner_id", "currency", "available_at");

-- CreateIndex
CREATE INDEX "commission_entries_application_id_payment_id_idx" ON "commission_entries"("application_id", "payment_id");

-- CreateIndex
CREATE INDEX "commission_entries_application_id_created_at_idx" ON "commission_entries"("application_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "commission_entries_application_id_dedupe_key_key" ON "commission_entries"("application_id", "dedupe_key");

-- CreateIndex
CREATE INDEX "referral_payouts_partner_id_created_at_idx" ON "referral_payouts"("partner_id", "created_at");

-- CreateIndex
CREATE INDEX "referral_payouts_application_id_created_at_idx" ON "referral_payouts"("application_id", "created_at");

-- AddForeignKey
ALTER TABLE "referral_programs" ADD CONSTRAINT "referral_programs_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_program_amounts" ADD CONSTRAINT "referral_program_amounts_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_program_amounts" ADD CONSTRAINT "referral_program_amounts_program_id_fkey" FOREIGN KEY ("program_id") REFERENCES "referral_programs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_partners" ADD CONSTRAINT "referral_partners_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_partners" ADD CONSTRAINT "referral_partners_program_id_fkey" FOREIGN KEY ("program_id") REFERENCES "referral_programs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_partners" ADD CONSTRAINT "referral_partners_end_user_id_fkey" FOREIGN KEY ("end_user_id") REFERENCES "end_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_codes" ADD CONSTRAINT "referral_codes_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_codes" ADD CONSTRAINT "referral_codes_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "referral_partners"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_attributions" ADD CONSTRAINT "referral_attributions_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_attributions" ADD CONSTRAINT "referral_attributions_program_id_fkey" FOREIGN KEY ("program_id") REFERENCES "referral_programs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_attributions" ADD CONSTRAINT "referral_attributions_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "referral_partners"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_attributions" ADD CONSTRAINT "referral_attributions_code_id_fkey" FOREIGN KEY ("code_id") REFERENCES "referral_codes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_attributions" ADD CONSTRAINT "referral_attributions_referee_end_user_id_fkey" FOREIGN KEY ("referee_end_user_id") REFERENCES "end_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_entries" ADD CONSTRAINT "commission_entries_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_entries" ADD CONSTRAINT "commission_entries_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "referral_partners"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_entries" ADD CONSTRAINT "commission_entries_attribution_id_fkey" FOREIGN KEY ("attribution_id") REFERENCES "referral_attributions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_entries" ADD CONSTRAINT "commission_entries_payout_id_fkey" FOREIGN KEY ("payout_id") REFERENCES "referral_payouts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_payouts" ADD CONSTRAINT "referral_payouts_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "applications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_payouts" ADD CONSTRAINT "referral_payouts_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "referral_partners"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Bounds Prisma cannot express. A rate is basis points of a whole, money is
-- positive minor units in an upper-case ISO 4217 currency.
ALTER TABLE "referral_programs" ADD CONSTRAINT "referral_programs_terms_in_bounds" CHECK (
  ("basis_points" IS NULL OR "basis_points" BETWEEN 1 AND 10000)
  AND ("commission_kind" = 'PERCENT') = ("basis_points" IS NOT NULL)
  AND "hold_days" BETWEEN 0 AND 365
  AND "attribution_window_days" BETWEEN 1 AND 365
  AND ("conversion_window_days" IS NULL OR "conversion_window_days" BETWEEN 1 AND 3650)
  AND ("max_commissioned_payments" IS NULL OR "max_commissioned_payments" >= 1)
  AND ("commission_months" IS NULL OR "commission_months" >= 1)
);
ALTER TABLE "referral_program_amounts" ADD CONSTRAINT "referral_program_amounts_positive"
  CHECK ("amount" > 0 AND "currency" ~ '^[A-Z]{3}$');
ALTER TABLE "referral_partners" ADD CONSTRAINT "referral_partners_rate_in_bounds"
  CHECK ("basis_points" IS NULL OR "basis_points" BETWEEN 1 AND 10000);
ALTER TABLE "commission_entries" ADD CONSTRAINT "commission_entries_currency_iso"
  CHECK ("currency" ~ '^[A-Z]{3}$' AND "amount" <> 0);
ALTER TABLE "referral_payouts" ADD CONSTRAINT "referral_payouts_positive"
  CHECK ("amount" > 0 AND "currency" ~ '^[A-Z]{3}$');
