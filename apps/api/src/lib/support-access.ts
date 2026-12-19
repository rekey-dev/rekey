/**
 * What a support-level grant (`APP_SUPPORT`, `APP_SUPPORT_SENIOR`) may do.
 *
 * The other grant roles are presets over the scope vocabulary. The support
 * levels are not, on purpose: `end-users:write` also changes a customer's
 * role and the profile schema, and `billing:write` also edits plans and
 * provider credentials, so no write scope is narrow enough to hand to a
 * support desk. Instead a route names the one support action it performs
 * (`config.supportAction`), and a support grant is admitted to a write only
 * when the Application's settings list that action for its level. A write
 * route with no tag is closed to both levels, whatever its scope.
 *
 * Every check here runs only for a caller whose grant on the Application is a
 * support level. Owners, admins and the three older grant roles never reach
 * this file.
 */

import {
  parseSupportConfig,
  supportActionsFor,
  type SupportAction,
  type SupportConfig,
  type SupportGrantRole,
} from '@rekey.dev/shared-types';
import { prisma } from './prisma.js';
import { RekeyError } from './error.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** The support action this route performs. Absent: closed to support levels unless it is a read their preset covers. */
    supportAction?: SupportAction;
  }
}

/** Marks an error as a refusal of a support grant, so the request adapter records it. */
const DENIED_LEVEL = 'supportLevel';

function denied(role: SupportGrantRole, code: string, message: string, fix: string): RekeyError {
  return new RekeyError({ statusCode: 403, code, message, fix, details: { [DENIED_LEVEL]: role } });
}

/** The support level a refusal was about, or null when the error is something else. */
export function deniedSupportLevel(err: unknown): SupportGrantRole | null {
  if (!(err instanceof RekeyError)) return null;
  const level = err.details?.[DENIED_LEVEL];
  return level === 'APP_SUPPORT' || level === 'APP_SUPPORT_SENIOR' ? level : null;
}

async function supportConfigOf(applicationId: string): Promise<SupportConfig> {
  // One indexed read per support request, uncached. Cache beside the
  // grants in operator-auth-cache.ts if a support desk ever makes this hot.
  const app = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { supportConfig: true },
  });
  return parseSupportConfig(app?.supportConfig);
}

/** Whether the operator has an authenticator app or a passkey, as `requireMfa` reads it. */
export async function hasSecondFactor(operatorUserId: string): Promise<boolean> {
  const [totp, passkeys] = await Promise.all([
    prisma.tenantMfaCredential.findUnique({
      where: { tenantUserId: operatorUserId },
      select: { enrolledAt: true },
    }),
    prisma.tenantWebAuthnCredential.count({ where: { tenantUserId: operatorUserId } }),
  ]);
  return holdsSecondFactor(totp?.enrolledAt ?? null, passkeys);
}

/**
 * What "has a second factor" means for an operator account: an enrolled
 * authenticator app, or at least one passkey. The support portal's
 * `requireMfa` check and the member list's `hasSecondFactor` both read this,
 * so the Support team page predicts exactly who the portal will refuse.
 *
 * @example holdsSecondFactor(null, 1) // true
 */
export function holdsSecondFactor(totpEnrolledAt: Date | null, passkeyCount: number): boolean {
  return totpEnrolledAt !== null || passkeyCount > 0;
}

export interface SupportCaller {
  role: SupportGrantRole;
  /** The operator, or null when the auth path did not carry one. */
  operatorUserId: string | null;
  /** True only for a browser session. A token or an MCP call is refused. */
  interactive: boolean;
}

export interface SupportAdmission {
  config: SupportConfig;
  /** The action admitted, or null for a read the level's preset covers. */
  action: SupportAction | null;
  /**
   * True when the route's tag admitted the request, so the scope gate must not
   * run: the scope the route declares is one no support level holds.
   */
  byAction: boolean;
}

/**
 * Admit or refuse a support grant on one Application. Throws the refusal.
 *
 * @example
 * await admitSupport('app_1', { role: 'APP_SUPPORT', operatorUserId: 'usr_1', interactive: true }, 'write', 'devices.release');
 */
export async function admitSupport(
  applicationId: string,
  caller: SupportCaller,
  need: 'read' | 'write' | 'billing-write',
  action: SupportAction | undefined,
  /** The route is a read gated by one scope, and the level's preset holds that scope. */
  readCovered: boolean,
): Promise<SupportAdmission> {
  const config = await supportConfigOf(applicationId);
  if (!config.enabled) {
    throw denied(
      caller.role,
      'SUPPORT_PORTAL_DISABLED',
      'The support portal is switched off for this Application.',
      'Ask a workspace owner or admin to switch it on in the Application settings.',
    );
  }
  if (!caller.interactive || caller.operatorUserId === null) {
    throw denied(
      caller.role,
      'SUPPORT_SESSION_REQUIRED',
      'A support grant works only from a signed-in browser session.',
      'Sign in to the support portal. Access tokens and MCP clients are not accepted for support grants.',
    );
  }
  if (config.requireMfa && !(await hasSecondFactor(caller.operatorUserId))) {
    throw denied(
      caller.role,
      'SUPPORT_MFA_REQUIRED',
      'This Application requires a second factor for support access.',
      'Set up two-factor sign-in or a passkey on your account, then try again.',
    );
  }
  const held = supportActionsFor(config, caller.role);
  if (action !== undefined && held.includes(action)) return { config, action, byAction: true };
  // An untagged route admits a support level only as a scope-gated read its
  // preset covers. `open`, `floor` and `project` routes shape or floor
  // themselves for the older roles and were never written with a support
  // level in mind, so they stay closed.
  if (need === 'read' && readCovered) return { config, action: null, byAction: false };
  throw denied(
    caller.role,
    'SUPPORT_ACTION_NOT_ALLOWED',
    'Your support level does not allow this action on this Application.',
    'Ask a workspace owner or admin to do it, or to add the action to your support level.',
  );
}
