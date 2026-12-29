-- AlterTable
ALTER TABLE "oauth_auth_codes" ADD COLUMN     "resource" TEXT;

-- AlterTable
ALTER TABLE "refresh_tokens" ADD COLUMN     "resource" TEXT;
