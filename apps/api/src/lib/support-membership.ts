/**
 * What a membership of kind SUPPORT may call on the operator API.
 *
 * Such a membership was added to help one Application's customers in the
 * support portal. Left alone it would keep what every workspace MEMBER has:
 * the member list, the Application list, and creating a workspace of its own
 * where `WORKSPACE_CREATION` is open. So each of the three places an operator
 * credential is admitted (browser session, personal access token, MCP bearer)
 * calls `refuseSupportMembership` once the membership is known.
 *
 * The kind is a column on the membership (`TenantMembership.kind`), loaded
 * with it, so this costs no query. It is deliberately not worked out from the
 * grants: an agent whose last grant is removed is still an agent, with nothing
 * to reach, and not a member of the workspace with the panel open to them.
 *
 * A session is let through on two kinds of route and no others:
 *
 *   1. one that declares `config.supportSurface: 'self'` (see
 *      `lib/route-access.ts`): the caller's own account, and finding their
 *      portal;
 *   2. one registered under a single Application, where the per-Application
 *      decision in `lib/support-access.ts` takes over.
 *
 * Both are read off the route the router matched, never off the request URL.
 * A token or an MCP client is refused outright: a support level works from a
 * browser session only.
 *
 * This is the check on a request. Three other places keep such a credential
 * from existing at all, so that this one is the last line and not the only
 * one: `setMemberKind` revokes a membership's tokens and MCP grants when it
 * becomes SUPPORT, `operatorTokensService.mint` refuses to create a token for
 * one, and the MCP consent, code exchange and refresh refuse a workspace where
 * the account is one (`tenant-mcp/oauth.routes.ts`, `oauth.service.ts`).
 */

import type { FastifyRequest } from 'fastify';
import type { TenantMembershipKind } from '@prisma/client';
import { RekeyError } from './error.js';
import { READ_METHODS } from './read-methods.js';
import { recordSecurityEvent, requestContext } from './security-events.js';

/** How the request authenticated. */
export type OperatorCredential = 'session' | 'token' | 'mcp';

/**
 * Every per-Application operator route is registered under this prefix with
 * the Application id as the next segment. The colon is what tells one of them
 * from the collection root (`/api/v1/tenant/applications/`) and from a static
 * sibling such as `/api/v1/tenant/applications/check-slug`.
 */
const UNDER_ONE_APPLICATION = '/api/v1/tenant/applications/:';

/**
 * Whether a SUPPORT membership's session may call the route the router
 * matched. `route` is `request.routeOptions`; a request that matched nothing
 * has no pattern and is refused.
 *
 * @example
 * supportSessionMayCall({ url: '/api/v1/tenant/applications/:id/end-users', config: {} }); // true
 * supportSessionMayCall({ url: '/api/v1/tenant/applications/check-slug', config: {} });    // false
 * supportSessionMayCall({ url: '/api/v1/tenant/auth/me', config: { supportSurface: 'self' } }); // true
 */
export function supportSessionMayCall(
  route: { url?: string | undefined; config?: { supportSurface?: 'self' | undefined } | undefined } | undefined,
): boolean {
  if (route?.config?.supportSurface === 'self') return true;
  return typeof route?.url === 'string' && route.url.startsWith(UNDER_ONE_APPLICATION);
}

/** The refusal a SUPPORT membership gets everywhere it may not go. */
export function supportPortalOnly(): RekeyError {
  return new RekeyError({
    statusCode: 403,
    code: 'SUPPORT_PORTAL_ONLY',
    message: 'This account is a support agent. It works in the support portal only.',
    fix:
      'Open the support portal address your workspace gave you. To use the operator panel or API, ask a ' +
      'workspace owner or admin to make you a workspace member (Team, Support agents).',
  });
}

/**
 * Refuse a SUPPORT membership where it may not go; a no-op for every other
 * membership. Call it after the membership is loaded and before the request
 * is treated as authenticated.
 *
 * @example
 * refuseSupportMembership(request, { kind: membership.kind, tenantUserId: user.id, tenantId }, 'session');
 */
export function refuseSupportMembership(
  request: FastifyRequest,
  membership: { kind: TenantMembershipKind; tenantUserId: string; tenantId: string },
  via: OperatorCredential,
): void {
  if (membership.kind !== 'SUPPORT') return;
  if (via === 'session' && supportSessionMayCall(request.routeOptions)) return;

  // Recorded so an owner can see the attempt, except for a read on a session.
  // That is what a panel tab left open produces on every page it loads, it
  // changes nothing, and a row for each would bury the entries worth reading:
  // a write that was tried, and a token or an MCP client presented for an
  // account that should have neither. Not awaited: the refusal does not wait
  // for the log.
  if (via !== 'session' || !READ_METHODS.has(request.method)) {
    void recordSecurityEvent({
      type: 'operator.support_membership_denied',
      actorType: 'operator',
      actorId: membership.tenantUserId,
      tenantId: membership.tenantId,
      ...requestContext(request),
      metadata: {
        via,
        code: 'SUPPORT_PORTAL_ONLY',
        route: `${request.method} ${request.routeOptions?.url ?? ''}`,
      },
    });
  }
  throw supportPortalOnly();
}
