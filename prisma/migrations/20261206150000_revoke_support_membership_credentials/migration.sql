-- A portal-only membership (kind SUPPORT) holds no personal access token and
-- no MCP grant for its workspace. Converting a member at runtime revokes them
-- (`setMemberKind` in tenant-workspaces.service.ts); the backfill that made
-- members whose only grants were support levels into SUPPORT
-- (20261206120000_support_membership_kind) did not. Their credentials are
-- refused on use, but would start working again if the member were made a
-- workspace member later. This does here what `setMemberKind` does, for every
-- (operator, workspace) whose membership is SUPPORT:
--   - personal access tokens: `revoked_at` set where it is not;
--   - MCP refresh tokens: `revoked_at` set where it is not;
--   - MCP authorization codes not yet exchanged: deleted.
-- Only rows still live are touched, so running it again changes nothing, and
-- each statement is a plain row update or delete, safe on a live database.

UPDATE "tenant_api_tokens" AS t
SET "revoked_at" = CURRENT_TIMESTAMP
FROM "tenant_memberships" AS m
WHERE m."kind" = 'SUPPORT'
  AND t."tenant_user_id" = m."tenant_user_id"
  AND t."tenant_id" = m."tenant_id"
  AND t."revoked_at" IS NULL;

UPDATE "tenant_mcp_refresh_tokens" AS r
SET "revoked_at" = CURRENT_TIMESTAMP
FROM "tenant_memberships" AS m
WHERE m."kind" = 'SUPPORT'
  AND r."tenant_user_id" = m."tenant_user_id"
  AND r."tenant_id" = m."tenant_id"
  AND r."revoked_at" IS NULL;

DELETE FROM "tenant_oauth_auth_codes" AS c
USING "tenant_memberships" AS m
WHERE m."kind" = 'SUPPORT'
  AND c."tenant_user_id" = m."tenant_user_id"
  AND c."tenant_id" = m."tenant_id"
  AND c."consumed_at" IS NULL;
