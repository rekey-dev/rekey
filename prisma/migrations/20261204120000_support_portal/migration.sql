-- Two grant levels for the support portal and the Application's settings for
-- it. Additive: no existing row changes, and no existing grant gains access.
ALTER TYPE "ApplicationGrantRole" ADD VALUE IF NOT EXISTS 'APP_SUPPORT';
ALTER TYPE "ApplicationGrantRole" ADD VALUE IF NOT EXISTS 'APP_SUPPORT_SENIOR';

ALTER TABLE "applications" ADD COLUMN "support_config" JSONB NOT NULL DEFAULT '{}';
