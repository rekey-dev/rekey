-- Two things a support membership (tenant_memberships.kind = 'SUPPORT') rests
-- on, moved from application code into the schema:
--
--   1. An invitation says what kind of membership it creates. It was worked
--      out from the invitation's app grants when it was accepted, so a resend
--      that cleared them, or deleting the one Application they named, turned
--      an invited support agent into a member of the workspace.
--   2. A support membership is always a MEMBER. The service checked that, with
--      nothing to stop two concurrent requests from each passing the check.
--
-- Additive, and safe on a database with rows: one new column with a default,
-- data repairs that only ever take access away, then two CHECK constraints.

-- 1. What kind of membership an invitation creates. Every existing invitation
--    is STANDARD, which is what an accepted or revoked one was.
ALTER TABLE "tenant_invitations"
  ADD COLUMN "kind" "TenantMembershipKind" NOT NULL DEFAULT 'STANDARD';

-- Backfill, for invitations that can still be used (not accepted, not revoked;
-- an expired one can be sent again, so it counts): the rule the API applied at
-- accept time. Invited as a MEMBER, with at least one app grant, every one of
-- them a support level.
UPDATE "tenant_invitations" AS i
SET "kind" = 'SUPPORT'
WHERE i."role" = 'MEMBER'
  AND i."accepted_at" IS NULL
  AND i."revoked_at" IS NULL
  AND EXISTS (
    SELECT 1 FROM "tenant_invitation_grants" g WHERE g."invitation_id" = i."id"
  )
  AND NOT EXISTS (
    SELECT 1 FROM "tenant_invitation_grants" g
    WHERE g."invitation_id" = i."id"
      AND g."role" NOT IN ('APP_SUPPORT', 'APP_SUPPORT_SENIOR')
  );

-- 2. Repair memberships that break the rule before the constraint is added.
--    Only two concurrent admin requests could have produced one (a promotion
--    racing a conversion to support agent), so on almost every database these
--    statements match nothing.
--
--    Which way to repair. A row that is SUPPORT and OWNER or ADMIN records two
--    decisions that cannot both stand, and nothing says which was meant.
--    Resetting the kind to STANDARD would open the whole workspace (its
--    people, its keys, every Application) to an account somebody had asked to
--    confine to a support portal. Lowering the role to MEMBER takes access
--    away instead, and an owner can give it back in one click. So the role
--    gives way and the kind stays.
--
--    One exception, taken first: a workspace whose every OWNER is such a row.
--    Lowering those would leave it with no owner and no way to get one from
--    inside the product, which is worse than the alternative, and an OWNER was
--    made an owner by an owner. Those rows keep the role and lose the kind.
UPDATE "tenant_memberships" AS m
SET "kind" = 'STANDARD'
WHERE m."kind" = 'SUPPORT'
  AND m."role" = 'OWNER'
  AND NOT EXISTS (
    SELECT 1 FROM "tenant_memberships" o
    WHERE o."tenant_id" = m."tenant_id"
      AND o."role" = 'OWNER'
      AND o."kind" = 'STANDARD'
  );

UPDATE "tenant_memberships"
SET "role" = 'MEMBER'
WHERE "kind" = 'SUPPORT'
  AND "role" <> 'MEMBER';

--    The same race on a grant: a support membership holding a level that is
--    not a support level. The API refuses to act on such a grant, and the
--    level would give a support agent the Application's configuration, so it
--    is removed. The workspace-wide read from before per-application grants
--    goes too; converting to a support agent has always cleared it.
DELETE FROM "application_grants" AS g
USING "tenant_memberships" AS m
WHERE g."tenant_membership_id" = m."id"
  AND m."kind" = 'SUPPORT'
  AND g."role" NOT IN ('APP_SUPPORT', 'APP_SUPPORT_SENIOR');

UPDATE "tenant_memberships"
SET "legacy_workspace_read" = false
WHERE "kind" = 'SUPPORT'
  AND "legacy_workspace_read" = true;

-- 3. The constraints. Both tables hold a row per person per workspace, so the
--    scan each one makes while it is added is short.
ALTER TABLE "tenant_memberships"
  ADD CONSTRAINT "tenant_memberships_support_is_member"
  CHECK ("kind" <> 'SUPPORT' OR "role" = 'MEMBER');

-- An invitation cannot ask for what a membership cannot be. The backfill above
-- only marks MEMBER invitations, so no existing row breaks this.
ALTER TABLE "tenant_invitations"
  ADD CONSTRAINT "tenant_invitations_support_is_member"
  CHECK ("kind" <> 'SUPPORT' OR "role" = 'MEMBER');
