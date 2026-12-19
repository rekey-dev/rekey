-- DropForeignKey
ALTER TABLE "commission_entries" DROP CONSTRAINT "commission_entries_partner_id_fkey";

-- DropForeignKey
ALTER TABLE "referral_partners" DROP CONSTRAINT "referral_partners_program_id_fkey";

-- DropForeignKey
ALTER TABLE "referral_payouts" DROP CONSTRAINT "referral_payouts_partner_id_fkey";

-- AddForeignKey
ALTER TABLE "referral_partners" ADD CONSTRAINT "referral_partners_program_id_fkey" FOREIGN KEY ("program_id") REFERENCES "referral_programs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_entries" ADD CONSTRAINT "commission_entries_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "referral_partners"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_payouts" ADD CONSTRAINT "referral_payouts_partner_id_fkey" FOREIGN KEY ("partner_id") REFERENCES "referral_partners"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
