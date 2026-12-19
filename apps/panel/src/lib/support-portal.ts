/**
 * The support portal as the panel sees it: where it is deployed, an
 * Application's settings for it, and the two grant levels that use it.
 */

import { api, PanelApiError } from './api';
import { publicHttpUrl } from './public-url';

export const SUPPORT_LEVELS = ['APP_SUPPORT', 'APP_SUPPORT_SENIOR'] as const;
export type SupportLevel = (typeof SUPPORT_LEVELS)[number];

/** @example isSupportLevel('APP_SUPPORT') // true */
export function isSupportLevel(role: string | null | undefined): role is SupportLevel {
  return role === 'APP_SUPPORT' || role === 'APP_SUPPORT_SENIOR';
}

export interface SupportConfig {
  enabled: boolean;
  name?: string;
  requireMfa: boolean;
  requireReason: boolean;
  agentActions: string[];
  seniorActions: string[];
}

/** `GET /tenant/applications/:id/support-portal`. */
export interface SupportPortalSettings {
  application: { id: string; slug: string; name: string; applicationName: string };
  config: SupportConfig;
  actions: { key: string; label: string }[];
  viewer: { level: string; actions: string[] };
}

/** One portal on `GET /tenant/support-portal/mine`. */
export interface MySupportPortal {
  slug: string;
  name: string;
  enabled: boolean;
  /** The portal refuses an account with no second factor. */
  requireMfa: boolean;
}

/** `GET /tenant/support-portal/mine`. */
export interface MySupportPortals {
  /** The active membership is a support agent's. The same fact as its `kind` on `/me`. */
  supportOnly: boolean;
  /** The account has an authenticator app or a passkey. */
  hasSecondFactor: boolean;
  /** The apps in the active workspace the membership holds a support level on. */
  portals: MySupportPortal[];
  /** Portals in the account's other workspaces where it is a support agent. */
  elsewhere: (MySupportPortal & { tenantId: string; tenantName: string })[];
}

/**
 * The portal address that signs this panel session in to the portal at `slug`
 * and opens it (the portal's `session/start`, which comes back to the panel's
 * `/support-agent/handoff`).
 *
 * @example
 * supportPortalSignInUrl('https://support.example.com', 'acme'); // 'https://support.example.com/acme/session/start'
 */
export function supportPortalSignInUrl(base: string, slug: string): string {
  return `${base}/${encodeURIComponent(slug)}/session/start`;
}

/**
 * The support portals of the signed-in account in its active workspace. For
 * the `/support-agent` page only: whether an account is a support agent is on
 * `/me` (`memberships[].kind`), which every page already has. A refusal reads
 * as "no portals", which that page shows as nothing to open. The interrupt is
 * off for that reason: with it on, a 403 or 404 here is turned into the
 * panel's "forbidden" or "not found" page before the `catch` below sees it.
 */
export async function getMySupportPortals(): Promise<MySupportPortals> {
  try {
    return await api<MySupportPortals>({
      method: 'GET',
      path: '/api/v1/tenant/support-portal/mine',
      interruptOnAccessError: false,
    });
  } catch (err) {
    if (err instanceof PanelApiError) return { supportOnly: false, hasSecondFactor: false, portals: [], elsewhere: [] };
    throw err;
  }
}

/**
 * What the Team pages say when the API refuses a change because of the
 * person's panel access. One copy, so every page that can hit them agrees.
 *
 * Words used across the panel: a **level** is the per-app support access
 * (Support, Senior support); an **agent** is anyone holding a level; **panel
 * access** is the membership kind, "Support portal only" (SUPPORT) or
 * "Workspace member" (STANDARD).
 */
export const SUPPORT_MEMBERSHIP_ERRORS: Record<string, string> = {
  SUPPORT_MEMBERSHIP_GRANT_ROLE:
    'This person’s account is for the support portal only, so they can hold only the Support and Senior support levels. To give them other access, make them a workspace member first on Team, Support agents.',
  SUPPORT_MEMBERSHIP_ROLE:
    'This person’s account is for the support portal only, which is always the Member role. Make them a workspace member first on Team, Support agents, then change their role.',
  SUPPORT_MEMBERSHIP_HAS_OTHER_GRANTS:
    'This person has access to a product other than a support level, for example View only. Remove it on the Product access tab, then try again.',
};

/**
 * The success line after a Team or Support team action, by the `saved` value
 * the action redirects with.
 */
export const SUPPORT_TEAM_SAVED: Record<string, string> = {
  '1': 'Support portal settings saved.',
  added: 'Added to the support team.',
  level: 'Level changed.',
  removed: 'Removed from this product’s support team.',
  withdrawn: 'Invitation withdrawn. The link they were sent no longer works.',
  'portal-only': 'Their account is now for the support portal only.',
  'workspace-member': 'They are now a workspace member and can sign in to this panel.',
};

/**
 * Origin of the support portal this deployment runs, from the panel's own
 * `SUPPORT_PORTAL_URL`, or null when it runs none. Never a placeholder: an
 * address shown as live must be one an agent can open.
 *
 * @example
 * supportPortalBase('https://support.example.com/'); // 'https://support.example.com'
 * supportPortalBase(undefined); // null
 */
export function supportPortalBase(raw: string | undefined = process.env.SUPPORT_PORTAL_URL): string | null {
  return publicHttpUrl(raw);
}

/**
 * The settings form as the body `PUT .../support-portal` takes. The body
 * replaces the settings whole, so every list is sent even when empty; a blank
 * title is left out so the API falls back to the Application's name.
 *
 * @example
 * supportConfigBody(form); // { enabled: true, requireMfa: true, requireReason: false, agentActions: ['ban'], seniorActions: [] }
 */
export function supportConfigBody(formData: FormData): SupportConfig {
  const name = String(formData.get('name') ?? '').trim();
  return {
    enabled: formData.get('enabled') === 'on',
    ...(name !== '' && { name }),
    requireMfa: formData.get('requireMfa') === 'on',
    requireReason: formData.get('requireReason') === 'on',
    agentActions: formData.getAll('agentActions').map(String),
    seniorActions: formData.getAll('seniorActions').map(String),
  };
}
