/**
 * What an operator who is turned away from the portal is told, and the
 * document title the pages behind sign-in carry then. Server-only.
 */

import { loadPortal, type Refusal } from './portal';

/**
 * The heading and text for a refusal. `portalName` is the portal's public
 * title, which the API gives only to someone who may use the portal; for
 * anyone else it is null and the copy names nothing.
 *
 * @example
 * refusalCopy('SUPPORT_PORTAL_DISABLED', 'Acme Support').body; // 'Acme Support is switched off. Ask a workspace owner or admin.'
 */
export function refusalCopy(refusal: Refusal, portalName: string | null): { title: string; body: string } {
  const portal = portalName ?? 'this support portal';
  switch (refusal) {
    case 'NO_ACCESS':
      return {
        title: 'You are not on this support team',
        body: 'This account is not a member of the workspace this support portal belongs to: it was never added, or it was removed. Ask a workspace owner or admin to invite you, or sign in with the account they invited.',
      };
    case 'SUPPORT_PORTAL_NO_LEVEL':
      return {
        title: 'You have no level on this support portal',
        body: 'You are in its workspace, but you do not hold the Support or Senior support level on this product, or it was taken away. Ask a workspace owner or admin to give you one.',
      };
    case 'SUPPORT_PORTAL_DISABLED':
      return {
        title: 'This support portal is switched off',
        body: `${portalName ?? 'This support portal'} is switched off. Ask a workspace owner or admin.`,
      };
    case 'SUPPORT_MFA_REQUIRED':
      // The page that adds one is in the operator panel, not here. Where that
      // is follows this text: a link when this deployment knows the panel's
      // address (`lib/panel-url.ts`), words when it does not.
      return {
        title: 'Set up two-factor sign-in first',
        body: `${portalName ?? 'This support portal'} requires a second factor for support access. Add an authenticator app or a passkey to your account, then come back and try again.`,
      };
    case 'SUPPORT_SESSION_REQUIRED':
      return {
        title: 'Sign in again',
        body: 'Support access works only from a browser session signed in to this portal. Sign out, then sign in here again.',
      };
    case 'OTHER':
      return {
        title: 'This portal could not be opened',
        body: `Your account was refused. Ask a workspace owner or admin to check your access to ${portal}.`,
      };
  }
}

/**
 * The document title of a page behind sign-in: its own when the portal
 * opens, the refusal's heading when it does not (the layout shows the
 * refusal in place of the page).
 *
 * @example
 * export async function generateMetadata({ params }) { return { title: await pageTitle((await params).slug, 'Customer') }; }
 */
export async function pageTitle(slug: string, own: string): Promise<string> {
  const access = await loadPortal(slug);
  return access.kind === 'ok' ? own : refusalCopy(access.refusal, access.portalName).title;
}
