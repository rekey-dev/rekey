/**
 * Per-application access control for operator (tenant-session) routes.
 *
 * Replaces the old per-file `ensureAppInTenant` helper on every
 * /api/v1/tenant/applications/:id/* route. One call answers BOTH questions:
 *   1. Does this Application belong to the active workspace? (404 otherwise,
 *      same non-disclosure posture as before)
 *   2. Is the calling operator allowed to do `need` on it?
 *
 * Permission model (roadmap #8, v1, see prisma `ApplicationGrant`):
 *
 *   Workspace role  | Effect
 *   ----------------|---------------------------------------------------------
 *   OWNER / ADMIN   | Implicit full access to every Application (unchanged).
 *   MEMBER          | Grants are authoritative, INCLUDING when there are none.
 *                   | No grant on an Application → 404 APPLICATION_NOT_FOUND
 *                   | (even for reads). With a grant:
 *                   |   APP_VIEWER  → read only
 *                   |   APP_BILLING → read + billing-write (plans, coupons,
 *                   |                 entitlements, credit grants)
 *                   |   APP_ADMIN   → read + billing-write + write
 *                   | Insufficient grant role → 403 APP_ACCESS_DENIED.
 *   MEMBER, with    | LEGACY mode: read-only on every Application, writes 403
 *   legacyWorkspace | TENANT_ROLE_INSUFFICIENT. Set ONLY by the 2.0.0-rc.3
 *   Read = true     | backfill, for memberships that existed before grant-
 *                   | scoped access became the default. Cleared for good the
 *                   | moment any grant is set on the membership.
 *
 * CHANGED IN 2.0.0-rc.3 (behaviour change, see CHANGELOG). "MEMBER with zero
 * grants" used to mean "read every Application in the workspace", on the
 * grounds that members who predated grants must not lose access. But zero
 * grants is also what a freshly accepted MEMBER invitation produces, so the
 * migration accommodation was in fact the live default: inviting a contractor
 * as MEMBER handed them every Application's end-user roster (with emails),
 * API-key metadata, billing-credential status, payments, webhooks, coupons,
 * licences, organizations and email logs, 31 read endpoints on an Application
 * nobody had granted them. The accommodation is now an explicit per-membership
 * flag (`TenantMembership.legacyWorkspaceRead`) that only the backfill sets,
 * and the DEFAULT for every new membership is closed.
 *
 * Route classification ("need"):
 *   'read'         , GET surfaces (lists, stats, configs, logs).
 *   'billing-write', mutations on the billing catalog: plans, plan
 *                     entitlements, coupons, manual credit grants.
 *   'write'        , every other mutation: auth config, API keys, billing
 *                     credentials/config, OAuth config, end-users, licenses,
 *                     usage meters, organizations, webhooks, email, access
 *                     controls, session rotation.
 *
 * Routes that stay OWNER/ADMIN-only regardless of grants (extra-sensitive,
 * gated by `requireTenantRole(['OWNER','ADMIN'])` before this helper runs):
 * end-user DSAR export, impersonation, and the inbound request log.
 *
 * The decision is implemented ONCE, in `./access-context.ts`, over a plain
 * context rather than a request, that is what lets the MCP handlers share it
 * instead of carrying their own copy. This file keeps the request-shaped
 * adapters every REST route calls.
 */

import type { FastifyRequest } from 'fastify';
import { BillingConfigSchema } from '@rekey.dev/shared-types';
import {
  accessContextFromRequest,
  accessScope,
  applicationAccess,
  type AppAccess,
  type AppAccessNeed,
  type AppAccessScope,
} from './access-context.js';
import { NO_SCOPES } from './operator-scopes.js';
import { SUPPORT_REASON_HEADER, SUPPORT_REASON_MAX } from '@rekey.dev/shared-types';
import { RekeyError } from './error.js';
import { prisma } from './prisma.js';
import { recordSecurityEvent, recordSecurityEventIn, requestContext } from './security-events.js';
import { deniedSupportLevel } from './support-access.js';
import { supportEmailOf } from './email-transport.js';

// These two are the request-shaped adapters over the decision in
// ./access-context.ts; names, signatures and observable behaviour unchanged.
export type { AppAccess, AppAccessNeed, AppAccessScope };

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * `'exempt'`: an Application's "require a reason" setting does not apply
     * to this support action. Only for a route whose own body is the written
     * record (a note on a support case): asking why someone wrote a note asks
     * for the note twice. The action is still recorded, with a reason when
     * one is sent.
     */
    supportReason?: 'exempt';
  }
}

/**
 * Assert the Application belongs to the active workspace AND the caller may
 * perform `need` on it. Must run after `requireTenantSession`.
 */
export async function ensureAppAccess(
  req: FastifyRequest,
  applicationId: string,
  need: AppAccessNeed,
): Promise<AppAccess> {
  // The scope this route needs is its own declaration (lib/route-access.ts),
  // so the 128 call sites keep their signature and every one is gated.
  const declared = req.routeOptions?.config?.access;
  const supportAction = req.routeOptions?.config?.supportAction;
  let access: AppAccess;
  try {
    access = await applicationAccess(
      await accessContextFromRequest(req),
      applicationId,
      need,
      declared,
      supportAction,
    );
  } catch (err) {
    const level = deniedSupportLevel(err);
    // A refused support grant is recorded, so an owner sees the attempt.
    if (level !== null && err instanceof RekeyError) {
      await recordSecurityEvent(supportEvent(req, applicationId, 'operator.support_action_denied', {
        level,
        code: err.code,
        ...(supportAction !== undefined && { action: supportAction }),
      }));
    }
    throw err;
  }
  if (access.support && access.support.action !== null && need !== 'read') {
    // The record is written BEFORE the handler runs and its failure refuses
    // the request: a support action never happens without its entry.
    const reason = supportReasonOf(req);
    const exempt = req.routeOptions?.config?.supportReason === 'exempt';
    if (reason === null && access.support.config.requireReason && !exempt) {
      throw new RekeyError({
        statusCode: 400,
        code: 'SUPPORT_REASON_REQUIRED',
        message: 'This Application requires a reason for every support action.',
        fix: `Send the reason (1 to ${SUPPORT_REASON_MAX} characters) in the ${SUPPORT_REASON_HEADER} header.`,
      });
    }
    await recordSecurityEventIn(prisma, supportEvent(req, applicationId, 'operator.support_action', {
      level: access.level,
      action: access.support.action,
      ...(reason !== null && { reason }),
    }));
  }
  // For the request log: the scope that admitted this, if a gate ran. An
  // OWNER/ADMIN is never gated, so recording the route's scope for them
  // would claim an authority check that did not happen.
  req.accessDecision = {
    scope:
      access.level !== 'workspace-admin' && declared !== undefined && 'scope' in declared ? declared.scope : null,
    level: access.level,
  };
  return access;
}

/** The reason header, URI-decoded and trimmed, or null when absent, blank, malformed or over-long. */
function supportReasonOf(req: FastifyRequest): string | null {
  const raw = req.headers[SUPPORT_REASON_HEADER];
  if (typeof raw !== 'string') return null;
  let reason: string;
  try {
    // Headers are ASCII; the portal percent-encodes so any language survives.
    reason = decodeURIComponent(raw).trim();
  } catch {
    return null;
  }
  return reason.length >= 1 && reason.length <= SUPPORT_REASON_MAX ? reason : null;
}

function supportEvent(
  req: FastifyRequest,
  applicationId: string,
  type: 'operator.support_action' | 'operator.support_action_denied',
  metadata: Record<string, unknown>,
) {
  const euid = (req.params as { euid?: unknown } | undefined)?.euid;
  return {
    type,
    actorType: 'operator' as const,
    actorId: req.tenantUser?.id ?? null,
    tenantId: req.tenantId ?? null,
    applicationId,
    ...requestContext(req),
    metadata: {
      ...metadata,
      route: `${req.method} ${req.routeOptions?.url ?? ''}`,
      ...(typeof euid === 'string' && { endUserId: euid }),
    },
  };
}

/**
 * Which Applications may the caller see at all? Used by the list endpoint
 * (which also feeds the panel sidebar + command palette).
 */
export async function appAccessScope(req: FastifyRequest): Promise<AppAccessScope> {
  // Mirrors the old inline check: an OWNER/ADMIN, or a request with no
  // membership id, is unrestricted. The adapter's fallback lookup is not
  // wanted here, the old code never did one for the scope question.
  // A support membership never takes the unrestricted answer, whatever its
  // role or membership id: `accessScope` narrows it to its support levels.
  const supportAgent = req.tenantMembershipKind === 'SUPPORT';
  if (!supportAgent && (req.tenantRole === 'OWNER' || req.tenantRole === 'ADMIN' || !req.tenantMembershipId)) {
    return { restricted: false, applicationIds: [], roleByApplicationId: new Map() };
  }
  return accessScope({
    tenantId: req.tenantId!,
    role: req.tenantRole!,
    membershipId: req.tenantMembershipId ?? null,
    kind: req.tenantMembershipKind,
    scopes: req.tenantScopes ?? NO_SCOPES,
  });
}

/**
 * APP_BILLING members manage money, not sign-in: blank out the auth/OAuth
 * configuration on Application payloads served to them ("can see revenue and
 * manage plans but not touch auth", roadmap #8).
 */
export function redactApplicationForBilling<
  T extends { authConfig?: unknown; oauthConfig?: unknown },
>(application: T): T {
  return { ...application, authConfig: {}, oauthConfig: {} };
}

/**
 * The Application with its `billingConfig` complete. The column holds the
 * JSON as it was last saved, so a setting added since is missing from it; a
 * read route answers with the default the API itself applies, never with a
 * gap. A stored config the schema refuses is returned as it is.
 *
 * @example
 * withBillingDefaults(application).billingConfig.onUnavailableCurrency; // 'fallback'
 */
export function withBillingDefaults<T extends { billingConfig: unknown }>(application: T): T {
  const parsed = BillingConfigSchema.safeParse(application.billingConfig);
  return parsed.success ? { ...application, billingConfig: parsed.data } : application;
}

/**
 * Remove the encrypted-credential blobs from an Application payload.
 *
 * `Application` carries `oauthCredentialsCiphertext` (OAuth client secrets),
 * `emailCredentialsCiphertext` (SMTP password) and
 * `billingCredentialsCiphertext` (the payment-provider API key and webhook
 * secret) as columns on the row. Routes that returned the row served all of them, an
 * external audit found the two credential blobs reaching a read-only
 * APP_VIEWER, which is a grant-scoped audience that only became reachable in
 * 2.0.0-rc.3.
 *
 * The plaintext is not exposed, so this is not a live credential leak. It is
 * still wrong on two counts: the dedicated endpoints deliberately redact these
 * (`email-config` returns a `hasCustomCredentials` boolean and nothing else),
 * so the app-detail route contradicted its own module's discipline; and
 * ciphertext in a browser is an offline attack surface that becomes a real
 * leak the day `ENCRYPTION_KEY` does. Nothing outside the API can use these
 * values for anything, so there is no reason to send them.
 *
 * Applied to every audience, not just the restricted ones, an OWNER has no
 * more use for a ciphertext blob than a viewer does.
 */
export function stripApplicationSecrets<T extends Record<string, unknown>>(application: T): T {
  const {
    oauthCredentialsCiphertext: _oauth,
    emailCredentialsCiphertext: _email,
    // The audit only caught the two above; this one is the same column class
    // and the most sensitive of the three, the payment-provider API key and
    // webhook secret.
    billingCredentialsCiphertext: _billing,
    ...safe
  } = application as Record<string, unknown>;
  return safe as T;
}

/**
 * An Application as a support level sees it in the list: which one it is and
 * the caller's access on it. None of its configuration.
 */
export function supportApplicationPayload<
  T extends { id: string; name: string; slug: string; environment: unknown; tenantId: string; createdAt: unknown; access: unknown },
>(application: T): Pick<T, 'id' | 'name' | 'slug' | 'environment' | 'tenantId' | 'createdAt' | 'access'> {
  const { id, name, slug, environment, tenantId, createdAt, access } = application;
  return { id, name, slug, environment, tenantId, createdAt, access };
}

/**
 * An Application row as every route returns it: no credential blobs,
 * `billingConfig` complete, and `supportEmail` at the top level where
 * `ApplicationDto` has it.
 *
 * @example
 * return { success: true, data: applicationPayload(await applicationsService.get(id)) };
 */
export function applicationPayload<T extends { billingConfig: unknown; emailConfig: unknown }>(
  application: T,
): T & { supportEmail: string | null } {
  return { ...stripApplicationSecrets(withBillingDefaults(application)), supportEmail: supportEmailOf(application) };
}
