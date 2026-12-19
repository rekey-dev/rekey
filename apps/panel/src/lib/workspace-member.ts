/**
 * Which signed-in pages a support agent may open.
 *
 * A membership of kind SUPPORT works in the support portal. In this panel it
 * has its own account and nothing else: the API refuses it on every route that
 * is not its own account or one Application's support routes. So the signed-in
 * pages are of two sorts:
 *
 *   - the account pages an agent needs (two-factor, passkeys, password,
 *     sessions, confirming the email address), which call only routes the API
 *     opens to an agent;
 *   - every other page, which belongs to the workspace.
 *
 * Each workspace section has a layout that calls `requireWorkspaceMember()`,
 * and so do the account pages about tokens, MCP clients and API requests. A
 * layout renders before the page under it, so an agent is sent to
 * `/support-agent` before the page asks the API for anything.
 * `test/support-agent-pages.test.ts` fails when a page under `(authed)` is
 * covered by neither: a new section is closed to agents until someone lists it
 * as an account page.
 *
 * This is where the panel sends an agent, not what keeps an agent out. The API
 * decides that (`lib/support-membership.ts` there), whatever the panel shows.
 */

import { redirect } from 'next/navigation';
import { getMe, type MeDto } from './api';

/** Where a support agent lands in the panel. */
export const SUPPORT_AGENT_HOME = '/support-agent';

/**
 * Whether the account is a support agent in its active workspace.
 *
 * @example
 * isSupportAgent(await getMe()); // true for a membership of kind SUPPORT
 */
export function isSupportAgent(me: Pick<MeDto, 'memberships' | 'activeTenantId'>): boolean {
  return me.memberships.find((m) => m.tenantId === me.activeTenantId)?.kind === 'SUPPORT';
}

/**
 * Send a support agent to its own page; return for everyone else. `getMe()` is
 * memoised per request, so this adds no API call to a render that already
 * went through the signed-in layout.
 *
 * @example
 * export default async function WorkspaceLayout({ children }) {
 *   await requireWorkspaceMember();
 *   return children;
 * }
 */
export async function requireWorkspaceMember(): Promise<void> {
  if (isSupportAgent(await getMe())) redirect(SUPPORT_AGENT_HOME);
}
