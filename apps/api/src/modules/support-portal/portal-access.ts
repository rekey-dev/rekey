/**
 * Who may use the support portal, and what a caller who may not is told.
 *
 * ## The rule
 *
 * `portalStanding` is the one rule. Everything that decides whether an
 * operator may use a portal asks it: finding a portal
 * (`GET /tenant/support-portal/resolve`, which is also what the portal's own
 * password sign-in asks after the password is checked), issuing a sign-in
 * code for it, spending that code, and listing an agent's portals
 * (`GET /tenant/support-portal/mine`).
 *
 * An operator may use the portal of an Application when their membership in
 * its workspace is one of:
 *   - an owner or an admin (and a workspace member, never a portal-only one);
 *   - a member holding `APP_ADMIN` on it (full access);
 *   - a member holding a support level on it (`APP_SUPPORT`,
 *     `APP_SUPPORT_SENIOR`).
 * A portal-only membership (kind SUPPORT) counts through a support level only,
 * whatever else its row says.
 *
 * Nobody else. `APP_VIEWER` and `APP_BILLING` reach no support action: the
 * portal's actions are writes tagged with an action (`lib/support-access.ts`),
 * which only the levels and full access are admitted to. A member still on
 * the grandfathered workspace-wide read (`legacyWorkspaceRead`) reads, and
 * writes nothing, so the same. The per-request decision on each action stays
 * with `lib/access-context.ts`; this only says whether the door is the
 * caller's.
 *
 * ## What a refused caller learns
 *
 *   - nobody in the workspace that owns the slug: `not-found`, the same as a
 *     slug that does not exist, so the answer is no way to find portals;
 *   - a member of that workspace who may not use it: `no-level`, and nothing
 *     else: not the Application's name, and not whether its portal is on (the
 *     standing is asked before the switch, so the two answers are the same);
 *   - someone who may use it, with the portal off: `disabled`, with the
 *     portal's public title.
 */

import { isSupportGrantRole, parseSupportConfig, type SupportGrantRole } from '@rekey.dev/shared-types';
import type { ApplicationGrantRole, TenantMembershipKind, TenantRole } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { resolveGrantSet, isWorkspaceAdmin } from '../../lib/access-context.js';
import { NO_SCOPES } from '../../lib/operator-scopes.js';
import { safeColor, safeText, safeUrl } from '../../lib/branding.js';

/** How an operator stands on one portal, or null when they may not use it. */
export type PortalStanding = 'workspace-admin' | 'APP_ADMIN' | SupportGrantRole;

/**
 * The rule. `grant` is the membership's grant on the Application, if any.
 *
 * @example
 *   portalStanding({ role: 'MEMBER', kind: 'STANDARD' }, 'APP_VIEWER'); // null
 *   portalStanding({ role: 'MEMBER', kind: 'SUPPORT' }, 'APP_SUPPORT'); // 'APP_SUPPORT'
 *   portalStanding({ role: 'OWNER', kind: 'STANDARD' }, undefined);     // 'workspace-admin'
 */
export function portalStanding(
  membership: { role: TenantRole; kind: TenantMembershipKind },
  grant: ApplicationGrantRole | undefined,
): PortalStanding | null {
  const level = grant !== undefined && isSupportGrantRole(grant) ? grant : null;
  // A portal-only membership reaches a portal through a support level and
  // through nothing else. One that is not a MEMBER cannot exist (a check
  // constraint), and is refused the way `lib/access-context.ts` refuses it.
  if (membership.kind === 'SUPPORT') return membership.role === 'MEMBER' ? level : null;
  if (level !== null) return level;
  if (isWorkspaceAdmin(membership.role)) return 'workspace-admin';
  if (grant === 'APP_ADMIN') return 'APP_ADMIN';
  return null;
}

export interface PortalApplication {
  id: string;
  tenantId: string;
  slug: string;
  name: string;
  portalBranding: unknown;
  supportConfig: unknown;
}

export type PortalAccess =
  | {
      kind: 'ok';
      application: PortalApplication;
      membership: { id: string; role: TenantRole; kind: TenantMembershipKind };
      standing: PortalStanding;
    }
  | { kind: 'not-found' }
  | { kind: 'no-level' }
  | { kind: 'disabled'; application: PortalApplication };

/** The portal's public title and look: what anyone sees on its sign-in page. The look is the hosted portal's, so the two match. */
export function portalLook(app: { name: string; portalBranding: unknown; supportConfig: unknown }): {
  name: string;
  applicationName: string;
  logoUrl: string | null;
  primaryColor: string | null;
} {
  const branding = (app.portalBranding ?? {}) as Record<string, unknown>;
  const applicationName = safeText(branding.displayName, 60) ?? app.name;
  return {
    name: parseSupportConfig(app.supportConfig).name ?? `${applicationName} Support`,
    applicationName,
    logoUrl: safeUrl(branding.logoUrl, true),
    primaryColor: safeColor(branding.primaryColor),
  };
}

/**
 * @example
 *   const access = await portalAccessFor(req.tenantUser!.id, 'acme');
 *   if (access.kind !== 'ok') throw refusalFor(access);
 */
export async function portalAccessFor(tenantUserId: string, slug: string): Promise<PortalAccess> {
  const application = await prisma.application.findUnique({
    where: { slug },
    select: { id: true, tenantId: true, slug: true, name: true, portalBranding: true, supportConfig: true, disabledAt: true },
  });
  if (!application || application.disabledAt !== null) return { kind: 'not-found' };
  const membership = await prisma.tenantMembership.findUnique({
    where: { tenantUserId_tenantId: { tenantUserId, tenantId: application.tenantId } },
    select: { id: true, role: true, kind: true },
  });
  if (!membership) return { kind: 'not-found' };
  const { disabledAt: _disabledAt, ...app } = application;
  // Grants are read for everyone, owners included: it is one cached read, and
  // the rule then sees the whole row rather than a short-circuit before it.
  const grants = await resolveGrantSet({
    tenantId: application.tenantId,
    role: membership.role,
    membershipId: membership.id,
    scopes: NO_SCOPES,
  });
  const standing = portalStanding(membership, grants.byApplication.get(application.id));
  if (standing === null) return { kind: 'no-level' };
  if (!parseSupportConfig(application.supportConfig).enabled) return { kind: 'disabled', application: app };
  return { kind: 'ok', application: app, membership, standing };
}
