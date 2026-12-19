/**
 * Which signed-in pages a support agent can open.
 *
 * A support agent has its account pages in this panel and nothing else. Every
 * other page under `(authed)` must sit below a layout that calls
 * `requireWorkspaceMember()`, which sends an agent to `/support-agent` before
 * the page asks the API for anything (see `src/lib/workspace-member.ts`).
 *
 * The list of account pages is written out here. A page added anywhere else is
 * closed to agents by the layout above it, and a new top-level section with no
 * such layout fails this test instead of quietly showing an agent a page of
 * refusals.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isSupportAgent } from '@/lib/workspace-member';

const authedDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'app', '(authed)');

/** The pages an agent may open, relative to `(authed)`. */
const AGENT_PAGES = [
  'account/(home)/passkeys/page.tsx',
  'account/(home)/security/page.tsx',
  'account/confirm-email/page.tsx',
  // Redirects to the security page and fetches nothing.
  'account/page.tsx',
];

function pagesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return pagesUnder(full);
    return entry.name === 'page.tsx' ? [full] : [];
  });
}

/** Whether a layout between the page and `(authed)`, the root one excluded, turns an agent away. */
function closedToAgents(page: string): boolean {
  for (let dir = path.dirname(page); dir !== authedDir; dir = path.dirname(dir)) {
    const layout = path.join(dir, 'layout.tsx');
    if (existsSync(layout) && /await requireWorkspaceMember\(\)/.test(readFileSync(layout, 'utf8'))) return true;
  }
  return false;
}

const rel = (file: string): string => path.relative(authedDir, file).split(path.sep).join('/');

describe('the signed-in pages and a support agent', () => {
  const pages = pagesUnder(authedDir);

  it('every page but the account pages turns a support agent away from a layout above it', () => {
    expect(pages.length).toBeGreaterThan(40);
    const open = pages.filter((p) => !closedToAgents(p)).map(rel).sort();
    expect(open).toEqual(AGENT_PAGES);
  });

  it('the account pages call nothing but the routes the API opens to an agent', () => {
    // The paths `supportSurface: 'self'` covers in the API, as far as these
    // pages use them. A call added here to any other route would be refused
    // for an agent, so it has to be a decision, made in this list.
    const allowed = [
      '/api/v1/tenant/auth/change-password',
      '/api/v1/tenant/auth/mfa/disable',
      '/api/v1/tenant/auth/mfa/setup',
      '/api/v1/tenant/auth/mfa/setup-confirm',
      '/api/v1/tenant/auth/mfa/status',
      '/api/v1/tenant/auth/passkeys',
      '/api/v1/tenant/auth/passkeys/register/complete',
      '/api/v1/tenant/auth/passkeys/register/start',
      '/api/v1/tenant/auth/sessions',
      '/api/v1/tenant/auth/sign-out-everywhere',
    ];
    const called = AGENT_PAGES.flatMap((p) => {
      const source = readFileSync(path.join(authedDir, p), 'utf8');
      // `/passkeys/${id}` and `/sessions/${id}` count as their collection.
      return [...source.matchAll(/['"`](\/api\/v1\/[^'"`$?]*)/g)].map((m) => m[1]!.replace(/\/$/, ''));
    });
    expect(called.length).toBeGreaterThan(8);
    expect([...new Set(called)].filter((c) => !allowed.includes(c))).toEqual([]);
  });

  it('tells a support agent from a workspace member by the active membership only', () => {
    const memberships = [
      { tenantId: 't_support', kind: 'SUPPORT' },
      { tenantId: 't_member', kind: 'STANDARD' },
    ] as Parameters<typeof isSupportAgent>[0]['memberships'];
    expect(isSupportAgent({ memberships, activeTenantId: 't_support' })).toBe(true);
    expect(isSupportAgent({ memberships, activeTenantId: 't_member' })).toBe(false);
    expect(isSupportAgent({ memberships, activeTenantId: 't_gone' })).toBe(false);
  });
});
