/**
 * Which routes a support membership's session may call, as a function of the
 * route the router matched and nothing else.
 *
 * `test/support-grant-access.test.ts` drives the gate through HTTP for the
 * routes that exist. This pins the rule itself, including the shapes no
 * registered route has today: a path that merely starts like the
 * per-Application prefix, and a request that matched no route.
 */

import { describe, expect, it } from 'vitest';
import { supportSessionMayCall } from '../src/lib/support-membership.js';

describe('supportSessionMayCall', () => {
  it('admits a route registered under one Application, by its pattern', () => {
    expect(supportSessionMayCall({ url: '/api/v1/tenant/applications/:id', config: {} })).toBe(true);
    expect(supportSessionMayCall({ url: '/api/v1/tenant/applications/:id/end-users/:euid/unlock', config: {} })).toBe(true);
    // No config object at all, as on a route that declares none.
    expect(supportSessionMayCall({ url: '/api/v1/tenant/applications/:id/payments' })).toBe(true);
  });

  it('refuses the Application collection and the static routes beside the per-Application ones', () => {
    expect(supportSessionMayCall({ url: '/api/v1/tenant/applications', config: {} })).toBe(false);
    expect(supportSessionMayCall({ url: '/api/v1/tenant/applications/', config: {} })).toBe(false);
    expect(supportSessionMayCall({ url: '/api/v1/tenant/applications/check-slug', config: {} })).toBe(false);
  });

  it('reads the pattern, so a request path that names an Application proves nothing', () => {
    // What a request URL looks like, not what a route pattern looks like: the
    // id is where the parameter would be.
    expect(supportSessionMayCall({ url: '/api/v1/tenant/applications/app_123/end-users', config: {} })).toBe(false);
    // A sibling prefix that only starts the same way.
    expect(supportSessionMayCall({ url: '/api/v1/tenant/applications-archive/:id', config: {} })).toBe(false);
    // The same tail under another prefix.
    expect(supportSessionMayCall({ url: '/api/v1/admin/tenant/applications/:id', config: {} })).toBe(false);
  });

  it('admits a route tagged for the caller’s own account, wherever it is', () => {
    expect(supportSessionMayCall({ url: '/api/v1/tenant/auth/me', config: { supportSurface: 'self' } })).toBe(true);
    expect(supportSessionMayCall({ url: '/api/v1/tenant/workspace/members', config: { supportSurface: 'self' } })).toBe(true);
  });

  it('refuses every other route, and one that carries any other value for the tag', () => {
    expect(supportSessionMayCall({ url: '/api/v1/tenant/auth/me', config: {} })).toBe(false);
    expect(supportSessionMayCall({ url: '/api/v1/tenant/workspace/members', config: {} })).toBe(false);
    expect(
      supportSessionMayCall({ url: '/api/v1/tenant/workspace/members', config: { supportSurface: true as unknown as 'self' } }),
    ).toBe(false);
  });

  it('refuses a request that matched no route', () => {
    expect(supportSessionMayCall(undefined)).toBe(false);
    expect(supportSessionMayCall({})).toBe(false);
    expect(supportSessionMayCall({ url: undefined, config: undefined })).toBe(false);
  });
});
