/**
 * Which Application a portal address names, and what the signed-in operator
 * may do in it. Every answer comes from the API; nothing here grants anything.
 *
 * Server-only module, never import from a client component.
 */

import { cache } from 'react';
import { cookies, headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import type { SupportAction, SupportConfig } from '@rekey.dev/shared-types';
import { ACCESS_COOKIE, REFRESH_COOKIE, SupportApiError, apiGet, isApiBusy, publicGet } from '@/lib/api';
import { RETURN_TO_HEADER, isSlug, nextWithin } from '@/lib/session-refresh';

/** What the portal shows before anyone signs in. */
export interface PortalLook {
  slug: string;
  name: string;
  applicationName: string;
  logoUrl: string | null;
  primaryColor: string | null;
}

export interface PortalContext {
  application: PortalLook & { id: string };
  config: SupportConfig;
  /** Every support action, with the label to show for it. */
  actions: Array<{ key: SupportAction; label: string }>;
  viewer: { level: string; actions: SupportAction[] };
}

export interface Resolved {
  applicationId: string;
  tenantId: string;
  activeWorkspace: boolean;
}

/**
 * Why a signed-in operator is not let into this portal.
 *
 *   - `NO_ACCESS`: not in the workspace that owns this portal (never added,
 *     or removed), or no portal at this address. The API answers both alike.
 *   - `SUPPORT_PORTAL_NO_LEVEL`: in the workspace, with no support level on
 *     this Application (never given one, or it was taken away).
 *   - `SUPPORT_PORTAL_DISABLED`: would be let in, but the portal is off.
 */
export type Refusal =
  | 'NO_ACCESS'
  | 'SUPPORT_PORTAL_NO_LEVEL'
  | 'SUPPORT_PORTAL_DISABLED'
  | 'SUPPORT_MFA_REQUIRED'
  | 'SUPPORT_SESSION_REQUIRED'
  | 'OTHER';

export type PortalAccess =
  | { kind: 'ok'; portal: PortalContext }
  | {
      kind: 'refused';
      refusal: Refusal;
      /**
       * The portal's public title, for someone who may use the portal (it is
       * switched off, or asks for a second factor). Null for anyone else: a
       * member who may not use it is told nothing about the Application.
       */
      portalName: string | null;
    };

type ResolveRefusal = 'NO_ACCESS' | 'SUPPORT_PORTAL_NO_LEVEL' | 'SUPPORT_PORTAL_DISABLED';

export type ResolveOutcome =
  | { kind: 'ok'; resolved: Resolved }
  | { kind: 'refused'; refusal: ResolveRefusal; portalName: string | null };

const REFUSALS: ReadonlySet<string> = new Set([
  'SUPPORT_PORTAL_NO_LEVEL',
  'SUPPORT_PORTAL_DISABLED',
  'SUPPORT_MFA_REQUIRED',
  'SUPPORT_SESSION_REQUIRED',
]);

/** `details.portalName` from an API refusal (`SUPPORT_PORTAL_DISABLED`), when it is a plain short string. */
function nameFrom(err: SupportApiError): string | null {
  const name = err.details?.portalName;
  return typeof name === 'string' && name.length > 0 && name.length <= 200 ? name : null;
}

/**
 * The portal's title and look, or `notFound()` when no portal answers at this
 * slug. Public: the sign-in page shows it.
 */
export const getPortalLook = cache(async (slug: string): Promise<PortalLook> => {
  if (!isSlug(slug)) notFound();
  try {
    return await publicGet<PortalLook>(`/api/v1/support-portal/config/${encodeURIComponent(slug)}`);
  } catch (err) {
    if (err instanceof SupportApiError && err.statusCode === 404) notFound();
    throw err;
  }
});

/** The Application behind `slug` for this operator, or why they may not use its portal. */
export async function resolvePortalAccess(slug: string): Promise<ResolveOutcome> {
  try {
    return { kind: 'ok', resolved: await apiGet<Resolved>(`/api/v1/tenant/support-portal/resolve?slug=${encodeURIComponent(slug)}`) };
  } catch (err) {
    if (!(err instanceof SupportApiError)) throw err;
    if (err.statusCode === 404) return { kind: 'refused', refusal: 'NO_ACCESS', portalName: null };
    if (err.statusCode === 403 && err.code === 'SUPPORT_PORTAL_NO_LEVEL') {
      return { kind: 'refused', refusal: err.code, portalName: null };
    }
    if (err.statusCode === 403 && err.code === 'SUPPORT_PORTAL_DISABLED') {
      return { kind: 'refused', refusal: err.code, portalName: nameFrom(err) };
    }
    throw err;
  }
}

/** The Application behind `slug` for this operator, or null when they may not use its portal. */
export async function resolvePortal(slug: string): Promise<Resolved | null> {
  const outcome = await resolvePortalAccess(slug);
  return outcome.kind === 'ok' ? outcome.resolved : null;
}

/** The portal's public title for a refusal page, or null when it is not public (switched off, say). */
async function lookName(slug: string): Promise<string | null> {
  try {
    return (await publicGet<PortalLook>(`/api/v1/support-portal/config/${encodeURIComponent(slug)}`)).name;
  } catch (err) {
    if (isApiBusy(err)) throw err;
    return null;
  }
}

/**
 * The portal for a signed-in operator, for the pages behind sign-in.
 *
 * Redirects to the sign-in page when the browser holds no session, and to the
 * workspace hop when the Application belongs to another of the operator's
 * workspaces (a render cannot store the session that switch returns).
 */
export const loadPortal = cache(async (slug: string): Promise<PortalAccess> => {
  if (!isSlug(slug)) notFound();
  const jar = await cookies();
  // Where the browser was going, so sign-in and the workspace hop return there.
  const back = nextWithin(slug, (await headers()).get(RETURN_TO_HEADER));
  const query = back && back !== `/${slug}` ? `?next=${encodeURIComponent(back)}` : '';
  if (!jar.get(ACCESS_COOKIE)?.value && !jar.get(REFRESH_COOKIE)?.value) redirect(`/${slug}/login${query}`);

  const outcome = await resolvePortalAccess(slug);
  if (outcome.kind === 'refused') return outcome;
  const { resolved } = outcome;
  if (!resolved.activeWorkspace) redirect(`/${slug}/workspace${query}`);

  try {
    const portal = await apiGet<PortalContext>(
      `/api/v1/tenant/applications/${encodeURIComponent(resolved.applicationId)}/support-portal`,
    );
    return { kind: 'ok', portal };
  } catch (err) {
    if (isApiBusy(err)) throw err;
    if (err instanceof SupportApiError && (err.statusCode === 403 || err.statusCode === 404)) {
      return {
        kind: 'refused',
        refusal: REFUSALS.has(err.code) ? (err.code as Refusal) : 'OTHER',
        // Only someone the resolve step let through gets here, so the
        // portal's public title is theirs to see.
        portalName: nameFrom(err) ?? (await lookName(slug)),
      };
    }
    throw err;
  }
});

/**
 * The portal, or null when the operator was refused. A page returns nothing
 * for null: the layout above it renders the refusal, and a page and its layout
 * render side by side, so the page cannot rely on the layout having stopped it.
 */
export async function portalOrNull(slug: string): Promise<PortalContext | null> {
  const access = await loadPortal(slug);
  return access.kind === 'ok' ? access.portal : null;
}

/** True when the viewer holds `action` on this Application. The API decides again on every request. */
export function holds(portal: PortalContext, action: SupportAction): boolean {
  return portal.viewer.actions.includes(action);
}

/** True when the viewer's level reads payments, subscriptions and credits. */
export function readsBilling(portal: PortalContext): boolean {
  return portal.viewer.level !== 'APP_SUPPORT';
}
