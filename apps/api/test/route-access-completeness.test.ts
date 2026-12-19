/**
 * Every operator route says what it is.
 *
 * The permission model reads `config.access` off the route (see
 * lib/route-access.ts). A route that ships without one is a route the gate
 * cannot reason about, and the failure mode is silent, because an
 * unclassified route is not refused, it is simply not governed. So this test
 * fails the build instead.
 *
 * It reads the LIVE route table, what the server actually registered, via the
 * `onRoute` hook, not a source grep. A route added to any file under an
 * operator prefix lands here the moment it is registered. Same discipline as
 * `cross-tenant-matrix.test.ts`, which reads `app.swagger()` for the same
 * reason.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { accessDeclarationRequired, routeAccessIsValid } from '../src/lib/route-access.js';
import { ALL_SCOPES, expandScopes, isScope, presetScopes } from '../src/lib/operator-scopes.js';

describe('route access declarations', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  const label = (m: string | string[], u: string): string =>
    `${Array.isArray(m) ? m.join('|') : m} ${u}`;

  it('every route under an operator prefix declares config.access', () => {
    const governed = app.routeAccess.filter((r) => accessDeclarationRequired(r.url));
    // Sanity: the table is populated at all. The seven operator route files
    // register well over a hundred routes; a hook that never fired would make
    // the assertion below pass vacuously.
    expect(governed.length).toBeGreaterThan(120);

    const missing = governed
      .filter((r) => r.access === undefined)
      .map((r) => label(r.method, r.url));
    expect(
      missing,
      'an operator route has no config.access — add { scope }, { floor }, { open } or { project }',
    ).toEqual([]);
  });

  it('every declaration is well-formed and names a scope the registry knows', () => {
    const bad = app.routeAccess
      .filter((r) => r.access !== undefined && !routeAccessIsValid(r.access))
      .map((r) => `${label(r.method, r.url)} → ${JSON.stringify(r.access)}`);
    expect(bad).toEqual([]);
  });

  it('the floors are floors: no scope is declared on a route the spec keeps role-gated', () => {
    // These may never carry a scope. A scope here is the escalation path the
    // spec's §2.3 exists to prevent, `team:write` on a member would let them
    // grant themselves everything and then rewrite their own scopes.
    const mustBeFloor = [
      /\/impersonate(\/end)?$/,
      /\/end-users\/:euid\/export$/,
      /\/contacts\/:contactId$/,
      /\/lists\/:listId\/export\.csv$/,
      /\/promote$/,
      /\/disable$/,
      /^\/api\/v1\/tenant\/workspace\/members\/:id(\/grants(\/:applicationId)?)?$/,
      /^\/api\/v1\/tenant\/workspace\/invitations(\/:id)?$/,
      /^\/api\/v1\/tenant\/workspace\/limits$/,
      // PATCH carries a security control (the operator MCP switch); GET and
      // POST on the same URL are open, not scoped, so the regex is safe.
      /^\/api\/v1\/tenant\/workspace$/,
    ];
    const violations = app.routeAccess
      .filter((r) => mustBeFloor.some((re) => re.test(r.url)))
      .filter((r) => r.access !== undefined && 'scope' in r.access)
      .map((r) => label(r.method, r.url));
    expect(violations).toEqual([]);
  });

  it('a support membership reaches exactly these routes outside one Application', () => {
    // The whole of what `supportSurface: 'self'` opens to a membership of kind
    // SUPPORT (lib/support-membership.ts): its own account, and finding its
    // portal. Written out, so that tagging one more route is a change someone
    // has to make here too, and a route added anywhere else stays closed to
    // support memberships without anyone deciding so.
    const pinned = [
      'DELETE /api/v1/tenant/auth/passkeys/:id',
      'DELETE /api/v1/tenant/auth/sessions/:id',
      'GET /api/v1/tenant/auth/me',
      'GET /api/v1/tenant/auth/mfa/status',
      'GET /api/v1/tenant/auth/passkeys',
      'GET /api/v1/tenant/auth/sessions',
      'GET /api/v1/tenant/support-portal/mine',
      'GET /api/v1/tenant/support-portal/resolve',
      'POST /api/v1/tenant/auth/change-password',
      'POST /api/v1/tenant/auth/mfa/disable',
      'POST /api/v1/tenant/auth/mfa/setup',
      'POST /api/v1/tenant/auth/mfa/setup-confirm',
      'POST /api/v1/tenant/auth/passkeys/register/complete',
      'POST /api/v1/tenant/auth/passkeys/register/start',
      'POST /api/v1/tenant/auth/resend-verification',
      'POST /api/v1/tenant/auth/sign-out-everywhere',
      'POST /api/v1/tenant/auth/switch-workspace',
      'POST /api/v1/tenant/auth/verify-email',
      'POST /api/v1/tenant/invitations/accept',
      'POST /api/v1/tenant/support-portal/handoff',
    ];
    // Fastify registers a HEAD beside every GET, carrying the same config.
    const tagged = app.routeAccess.filter((r) => r.supportSurface === 'self' && r.method !== 'HEAD');
    expect(tagged.map((r) => label(r.method, r.url)).sort()).toEqual(pinned);

    // Whatever the list says, never these: the workspace and its people, the
    // audit log, tokens and MCP, and the Application collection. Routes under
    // one Application need no tag, `lib/support-access.ts` decides there.
    const neverOpen = [
      '/api/v1/tenant/workspace',
      '/api/v1/tenant/security-events',
      '/api/v1/tenant/operator',
      '/api/v1/tenant/mcp',
      '/api/v1/tenant/applications',
    ];
    const misplaced = tagged
      .filter((r) => neverOpen.some((p) => r.url === p || r.url.startsWith(p + '/')))
      .map((r) => label(r.method, r.url));
    expect(misplaced).toEqual([]);

    // The other way in is a route pattern under one Application. That rests
    // on the first segment after the prefix always being the Application id.
    const notByApplicationId = app.routeAccess
      .filter((r) => r.url.startsWith('/api/v1/tenant/applications/:'))
      .filter((r) => !/^\/api\/v1\/tenant\/applications\/:id(\/|$)/.test(r.url))
      .map((r) => label(r.method, r.url));
    expect(notByApplicationId).toEqual([]);

    // And on every one of those routes reaching `ensureAppAccess`, which is
    // where a support level is held to its tagged actions. `{ open: true }`
    // means "no application, or the handler scopes its own result": a route
    // under one Application that said so would be a route a support
    // membership's session reaches with nothing deciding what it may do there.
    const openUnderOneApplication = app.routeAccess
      .filter((r) => r.url.startsWith('/api/v1/tenant/applications/:'))
      .filter((r) => r.access !== undefined && 'open' in r.access)
      .map((r) => label(r.method, r.url));
    expect(openUnderOneApplication).toEqual([]);
  });

  it('only a note on a support case is a support action that needs no reason', () => {
    // `supportReason: 'exempt'` switches off an Application's "require a
    // reason" for the route. Written out, so that exempting another route is a
    // change someone has to make here too.
    const exempt = app.routeAccess.filter((r) => r.supportReason === 'exempt' && r.method !== 'HEAD');
    expect(exempt.map((r) => label(r.method, r.url))).toEqual([
      'POST /api/v1/tenant/applications/:id/end-users/:euid/support/notes',
    ]);
  });

  it('documents SUPPORT_PORTAL_ONLY on the operations that can answer it, and on no other', () => {
    const paths = (app.swagger() as { paths: Record<string, Record<string, { responses?: Record<string, { description?: string }> }>> }).paths;
    const forbidden = (path: string, method: string): string => paths[path]?.[method]?.responses?.['403']?.description ?? '';

    // Session-only, closed to a support membership.
    expect(forbidden('/api/v1/tenant/workspace/members', 'get')).toContain('SUPPORT_PORTAL_ONLY');
    expect(forbidden('/api/v1/tenant/workspace/limits', 'get')).toContain('SUPPORT_PORTAL_ONLY');
    // Its own 403 text is kept in front of it.
    expect(forbidden('/api/v1/tenant/workspace/members', 'get')).toContain('TENANT_MEMBERSHIP_REVOKED');
    // Session-only, and a support membership may call it: it cannot answer the code.
    expect(forbidden('/api/v1/tenant/auth/me', 'get')).not.toContain('SUPPORT_PORTAL_ONLY');
    expect(forbidden('/api/v1/tenant/applications/{id}/end-users/', 'get')).not.toContain('SUPPORT_PORTAL_ONLY');
    // Under one Application but also open to a personal access token, which a support agent's never is.
    expect(forbidden('/api/v1/tenant/applications/{id}/coupons', 'get')).toContain('personal access token');
    // Not an operator route at all.
    expect(forbidden('/api/v1/auth/sign-in', 'post')).not.toContain('SUPPORT_PORTAL_ONLY');
    // Said once where the route says it itself.
    expect(forbidden('/api/v1/tenant/workspace', 'post').match(/SUPPORT_PORTAL_ONLY/g)).toHaveLength(1);
  });

  it('the registry is internally consistent', () => {
    expect(ALL_SCOPES.length).toBe(16);
    for (const s of ALL_SCOPES) expect(isScope(s)).toBe(true);
    expect(isScope('team:write')).toBe(false);
    expect(isScope('billing:both')).toBe(false);
    // write implies read
    expect([...expandScopes(['billing:write'])].sort()).toEqual(['billing:read', 'billing:write']);
    // unknown values are dropped on the READ path, never widened
    expect(expandScopes(['nope:write', 'billing:read']).size).toBe(1);
    // presets
    expect(presetScopes('APP_VIEWER').size).toBe(7);
    expect(presetScopes('APP_ADMIN').size).toBe(16);
    expect(presetScopes('APP_VIEWER').has('audience:read')).toBe(false);
    const billing = presetScopes('APP_BILLING');
    expect(billing.has('billing:write')).toBe(true);
    expect(billing.has('auth-config:read')).toBe(false);
    expect(billing.has('end-users:write')).toBe(false);
    expect(billing.has('audience:read')).toBe(false);
  });
});
