/**
 * The access token of a grant, by the server it is for: HS256 for the hosted
 * account tools, which only this API reads, and RS256 with the ID Token's key
 * for a server the developer runs, which verifies it against the JWKS.
 */

import type { Application } from '@prisma/client';
import {
  issueMcpAccessToken,
  issueMcpResourceAccessToken,
  verifyMcpAccessToken,
  verifyMcpResourceAccessToken,
  type McpAccessClaims,
  type McpResourceAccessClaims,
} from '../../lib/jwt.js';
import { getActiveSigningKey } from '../../lib/signing-keys.js';
import { ownMcpResources } from './mcp-resources.js';

export type GrantAccessClaims = McpAccessClaims | McpResourceAccessClaims;

export async function issueGrantAccessToken(args: {
  application: Application;
  issuer: string;
  endUserId: string;
  clientId: string;
  scope: string;
  /** Canonical URI of the developer's MCP server, or null for the hosted account tools. */
  resource: string | null;
  organizationId: string | null;
}): Promise<{ token: string; expiresAt: Date }> {
  const { application, issuer, endUserId, clientId, scope, resource, organizationId } = args;
  const { tokenGeneration } = application;
  if (resource === null) {
    return issueMcpAccessToken({
      endUserId,
      applicationId: application.id,
      tokenGeneration,
      audience: issuer,
      scope,
      organizationId,
    });
  }
  return issueMcpResourceAccessToken({
    endUserId,
    tokenGeneration,
    issuer,
    audience: resource,
    clientId,
    scope,
    organizationId,
    key: await getActiveSigningKey(),
  });
}

/**
 * Verify an access token for any server of this Application, for the places
 * that answer about a token rather than serve a resource. The hosted MCP
 * endpoint must not use this: it accepts only its own audience.
 *
 * The HS256 audiences include the developer's servers for the tokens issued
 * to them before those were signed with the JWKS key.
 */
export async function verifyForAnyResource(
  application: Application,
  issuer: string,
  token: string,
): Promise<GrantAccessClaims | null> {
  const own = ownMcpResources(application).map((r) => r.uri);
  for (const audience of [issuer, ...own]) {
    const claims = verifyMcpAccessToken(token, application.id, application.tokenGeneration, audience);
    if (claims) return claims;
  }
  return verifyMcpResourceAccessToken(token, {
    issuer,
    tokenGeneration: application.tokenGeneration,
    audiences: own,
  });
}
