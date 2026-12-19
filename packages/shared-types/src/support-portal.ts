/**
 * The support portal: what a support-level grant may do on one Application,
 * and the Application's own settings for it.
 *
 * A workspace MEMBER holding `APP_SUPPORT` or `APP_SUPPORT_SENIOR` on an
 * Application reaches only the routes tagged with a support action, and only
 * the actions the Application's settings list for their level. Owners and
 * admins choose those lists; nothing here is fixed per deployment.
 */

import { z } from 'zod';

/** Every action a support level can be given. Closed: a route names one of these. */
export const SUPPORT_ACTIONS = [
  'sign-in.unlock',
  'sign-in.send-verification',
  'sign-in.send-password-reset',
  'sessions.revoke',
  'devices.release',
  'devices.block',
  'licenses.release-activation',
  'support-mode.manage',
  'ban',
  'unban',
  'billing.refund',
  'billing.grant-credits',
] as const;
export type SupportAction = (typeof SUPPORT_ACTIONS)[number];

/** What the panel and the portal call each action. */
export const SUPPORT_ACTION_LABEL: Record<SupportAction, string> = {
  'sign-in.unlock': 'Unlock a locked account',
  'sign-in.send-verification': 'Resend the verification email',
  'sign-in.send-password-reset': 'Send a password reset email',
  'sessions.revoke': 'End sessions',
  'devices.release': 'Release devices',
  'devices.block': 'Block and unblock devices',
  'licenses.release-activation': 'Reset licence machines',
  'support-mode.manage': 'Open, change and end support mode',
  ban: 'Ban a customer',
  unban: 'Lift a ban',
  'billing.refund': 'Refund a payment',
  'billing.grant-credits': 'Grant credits',
};

export const SUPPORT_GRANT_ROLES = ['APP_SUPPORT', 'APP_SUPPORT_SENIOR'] as const;
export type SupportGrantRole = (typeof SUPPORT_GRANT_ROLES)[number];

/** @example isSupportGrantRole('APP_SUPPORT') // true */
export function isSupportGrantRole(role: string): role is SupportGrantRole {
  return role === 'APP_SUPPORT' || role === 'APP_SUPPORT_SENIOR';
}

/**
 * Whether a new invitation with this workspace role and these app grants
 * makes a support-portal-only account (membership kind SUPPORT): the Member
 * role, at least one grant, and every grant a support level. Anything else
 * makes a workspace member. An invitation with no grants is a teammate nobody
 * has given an app yet, not an agent.
 *
 * The one rule, read by the API when it stores an invitation's kind
 * (`membershipKindFor`) and by the panel's invite dialogs to say beforehand
 * what the invitation will make.
 *
 * @example
 * invitationMakesSupportAccount('MEMBER', [{ role: 'APP_SUPPORT' }]);                         // true
 * invitationMakesSupportAccount('MEMBER', [{ role: 'APP_SUPPORT' }, { role: 'APP_VIEWER' }]); // false
 */
export function invitationMakesSupportAccount(
  role: string,
  grants: ReadonlyArray<{ role: string }>,
): boolean {
  return role === 'MEMBER' && grants.length > 0 && grants.every((g) => isSupportGrantRole(g.role));
}

export const DEFAULT_AGENT_ACTIONS: readonly SupportAction[] = [
  'sign-in.unlock',
  'sign-in.send-verification',
  'sign-in.send-password-reset',
  'sessions.revoke',
  'devices.release',
  'devices.block',
  'licenses.release-activation',
  'support-mode.manage',
];

export const DEFAULT_SENIOR_ACTIONS: readonly SupportAction[] = [...SUPPORT_ACTIONS];

const Actions = z.array(z.enum(SUPPORT_ACTIONS)).max(SUPPORT_ACTIONS.length);

/**
 * `Application.supportConfig`. Every key has a default, so `{}` (the column's
 * default) parses to a portal that is off and, once switched on, strict.
 */
export const SupportConfigSchema = z
  .object({
    /** Off: support grants on this Application reach nothing. */
    enabled: z.boolean().default(false),
    /** The portal's title. Absent: the Application's name. */
    name: z.string().trim().min(1).max(60).optional(),
    /** Refuse a support grant whose holder has no second factor enrolled. */
    requireMfa: z.boolean().default(true),
    /** Refuse a support action sent without a reason. */
    requireReason: z.boolean().default(true),
    agentActions: Actions.default([...DEFAULT_AGENT_ACTIONS]),
    seniorActions: Actions.default([...DEFAULT_SENIOR_ACTIONS]),
  })
  .strict();
export type SupportConfig = z.infer<typeof SupportConfigSchema>;

/**
 * The stored value as settings, falling back to the defaults when it is not
 * one (a hand-edited row must close the portal, not open it).
 *
 * @example
 * parseSupportConfig({}).enabled // false
 */
export function parseSupportConfig(stored: unknown): SupportConfig {
  const parsed = SupportConfigSchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : SupportConfigSchema.parse({});
}

/** The actions a level holds under these settings. */
export function supportActionsFor(config: SupportConfig, role: SupportGrantRole): readonly SupportAction[] {
  return role === 'APP_SUPPORT_SENIOR' ? config.seniorActions : config.agentActions;
}

/** The request header a support action's reason travels in. */
export const SUPPORT_REASON_HEADER = 'x-rekey-support-reason';
export const SUPPORT_REASON_MAX = 500;

/** The most credits one support action may add. Larger grants stay with the billing roles. */
export const SUPPORT_CREDIT_GRANT_MAX = 1_000_000;
