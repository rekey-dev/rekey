-- What a workspace membership is for: STANDARD (uses the operator panel and
-- API) or SUPPORT (added to help customers in the support portal, and refused
-- everywhere else). Stored on the row instead of read off its grants, so that
-- removing a support agent's last grant leaves them with nothing rather than
-- with the workspace routes every member has.
CREATE TYPE "TenantMembershipKind" AS ENUM ('STANDARD', 'SUPPORT');

-- Additive: every existing membership is STANDARD, which is what it was.
ALTER TABLE "tenant_memberships"
  ADD COLUMN "kind" "TenantMembershipKind" NOT NULL DEFAULT 'STANDARD';

-- Backfill: a MEMBER who holds support-level grants and nothing else was
-- added as a support agent, so the row says so from here on. Left STANDARD:
-- owners and admins, a member with no grant at all, a member holding any
-- other level on any Application, and a member still on the grandfathered
-- workspace-wide read.
UPDATE "tenant_memberships" AS m
SET "kind" = 'SUPPORT'
WHERE m."role" = 'MEMBER'
  AND m."legacy_workspace_read" = false
  AND EXISTS (
    SELECT 1 FROM "application_grants" g WHERE g."tenant_membership_id" = m."id"
  )
  AND NOT EXISTS (
    SELECT 1 FROM "application_grants" g
    WHERE g."tenant_membership_id" = m."id"
      AND g."role" NOT IN ('APP_SUPPORT', 'APP_SUPPORT_SENIOR')
  );
