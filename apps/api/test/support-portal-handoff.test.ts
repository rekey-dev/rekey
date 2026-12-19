/**
 * Signing in to the support portal from a panel session:
 *   POST /api/v1/tenant/support-portal/handoff  (panel session: issue a code)
 *   POST /api/v1/tenant/auth/support-handoff    (portal: spend it for a session)
 *
 * The code is single use, short-lived, bound to one portal and to the value
 * the portal holds in its own cookie, and spending it asks everything a
 * sign-in would ask again. The session it makes claims no second factor.
 */

import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { verifyTenantAccessToken } from '../src/lib/tenant-jwt.js';
import { operatorTokensService } from '../src/modules/tenant-auth/operator-tokens.service.js';
import { HANDOFF_TTL_SECONDS } from '../src/modules/support-portal/support-handoff.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { MCP_WRITE_SCOPE, operatorMcpOAuthToken } from './operator-mcp-oauth-token.js';

operatorsConfirmTheirEmail();

interface World {
  ownerToken: string;
  agentToken: string;
  agentId: string;
  membershipId: string;
  tenantId: string;
  appId: string;
  slug: string;
  otherSlug: string;
}

describe('support portal sign-in from the panel', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  let n = 0;
  let ip = '10.98.0.1';
  const inject = (opts: Record<string, unknown>) => app.inject({ remoteAddress: ip, ...opts } as never);
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const code = (r: { json(): unknown }) => (r.json() as { error?: { code?: string } }).error?.code;

  async function signUp(email: string, extra: Record<string, unknown> = { workspaceName: 'Owner Co' }): Promise<string> {
    const r = await inject({ method: 'POST', url: '/api/v1/tenant/auth/sign-up', payload: { email, password: 'pw-one-two-three', ...extra } });
    expect(r.statusCode, r.body).toBe(201);
    return (r.json().data as { accessToken: string }).accessToken;
  }

  async function world(opts: { secondFactor?: boolean; requireMfa?: boolean } = {}): Promise<World> {
    ip = `10.98.${++n}.1`;
    const tag = `hof-${n}-${Math.random().toString(36).slice(2, 7)}`;
    const ownerToken = await signUp(`owner-${tag}@example.com`);
    const mkApp = async (suffix: string): Promise<string> => {
      const r = await inject({
        method: 'POST',
        url: '/api/v1/tenant/applications',
        headers: auth(ownerToken),
        payload: { name: `App ${suffix}`, slug: `${tag}-${suffix}` },
      });
      expect(r.statusCode).toBe(201);
      const id = (r.json().data as { id: string }).id;
      const on = await inject({
        method: 'PUT',
        url: `/api/v1/tenant/applications/${id}/support-portal`,
        headers: auth(ownerToken),
        payload: { enabled: true, requireMfa: opts.requireMfa ?? true },
      });
      expect(on.statusCode).toBe(200);
      return id;
    };
    const appId = await mkApp('a');
    await mkApp('b');
    const inv = await inject({
      method: 'POST',
      url: '/api/v1/tenant/workspace/invitations',
      headers: auth(ownerToken),
      payload: { email: `agent-${tag}@example.com`, role: 'MEMBER', appGrants: [{ applicationId: appId, role: 'APP_SUPPORT' }] },
    });
    expect(inv.statusCode).toBe(201);
    const agentToken = await signUp(`agent-${tag}@example.com`, { inviteKey: (inv.json().data as { token: string }).token });
    const agent = await prisma.tenantUser.findUniqueOrThrow({ where: { email: `agent-${tag}@example.com` }, select: { id: true } });
    const { tenantId } = await prisma.application.findUniqueOrThrow({ where: { id: appId }, select: { tenantId: true } });
    const membership = await prisma.tenantMembership.findUniqueOrThrow({
      where: { tenantUserId_tenantId: { tenantUserId: agent.id, tenantId } },
      select: { id: true },
    });
    if (opts.secondFactor !== false) {
      await prisma.tenantMfaCredential.create({
        data: { tenantUserId: agent.id, secretCiphertext: 'x', backupCodesCiphertext: 'x', enrolledAt: new Date() },
      });
    }
    return { ownerToken, agentToken, agentId: agent.id, membershipId: membership.id, tenantId, appId, slug: `${tag}-a`, otherSlug: `${tag}-b` };
  }

  /** What the portal holds in its cookie, and the binding it sends to the panel. */
  function portalState(): { state: string; binding: string } {
    const state = randomBytes(32).toString('base64url');
    return { state, binding: createHash('sha256').update(state).digest('base64url') };
  }

  const issue = (token: string, slug: string, binding: string) =>
    inject({ method: 'POST', url: '/api/v1/tenant/support-portal/handoff', headers: auth(token), payload: { slug, binding } });
  const redeem = (payload: { code: string; slug: string; state: string }) =>
    inject({ method: 'POST', url: '/api/v1/tenant/auth/support-handoff', payload });

  async function issued(w: World, slug = w.slug): Promise<{ code: string; state: string }> {
    const { state, binding } = portalState();
    const r = await issue(w.agentToken, slug, binding);
    expect(r.statusCode, r.body).toBe(200);
    return { code: (r.json().data as { code: string }).code, state };
  }

  it('signs the agent in to the portal once, with an ordinary operator session, and records both steps', async () => {
    const w = await world();
    const { code: c, state } = await issued(w);
    expect(c).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const first = await redeem({ code: c, slug: w.slug, state });
    expect(first.statusCode, first.body).toBe(200);
    const session = first.json().data as { accessToken: string; refreshToken: string; activeTenantId: string };
    expect(session.activeTenantId).toBe(w.tenantId);
    const claims = verifyTenantAccessToken(session.accessToken)!;
    expect(claims.typ).toBe('to_access');
    expect(claims.sub).toBe(w.agentId);

    const portal = await inject({ method: 'GET', url: `/api/v1/tenant/applications/${w.appId}/support-portal`, headers: auth(session.accessToken) });
    expect(portal.statusCode).toBe(200);

    // Spent: the same code a second time is refused.
    const again = await redeem({ code: c, slug: w.slug, state });
    expect(again.statusCode).toBe(401);
    expect(code(again)).toBe('SUPPORT_HANDOFF_INVALID');

    const events = await prisma.securityEvent.findMany({
      where: { actorId: w.agentId, type: { in: ['operator.support_handoff_issued', 'operator.support_handoff_redeemed'] } },
    });
    expect(events.map((e) => e.type).sort()).toEqual(['operator.support_handoff_issued', 'operator.support_handoff_redeemed']);
    expect(events.every((e) => e.applicationId === w.appId)).toBe(true);
    expect(JSON.stringify(events.map((e) => e.metadata))).not.toContain(c);
  });

  it('refuses a code spent with another slug, another browser\'s value, or after it expired', async () => {
    const w = await world();

    const forOther = await issued(w);
    const wrongSlug = await redeem({ code: forOther.code, slug: w.otherSlug, state: forOther.state });
    expect(code(wrongSlug)).toBe('SUPPORT_HANDOFF_INVALID');
    // The failed attempt spent it: it does not work for its own slug either.
    expect(code(await redeem({ code: forOther.code, slug: w.slug, state: forOther.state }))).toBe('SUPPORT_HANDOFF_INVALID');

    // Presented without the state it was bound to, as the portal does for a
    // browser that holds none: spent, so the right state afterwards is too late.
    const elsewhere = await issued(w);
    const wrongState = await redeem({ code: elsewhere.code, slug: w.slug, state: portalState().state });
    expect(code(wrongState)).toBe('SUPPORT_HANDOFF_INVALID');
    expect(code(await redeem({ code: elsewhere.code, slug: w.slug, state: elsewhere.state }))).toBe('SUPPORT_HANDOFF_INVALID');

    // The same when the state is not even shaped like one.
    const malformed = await issued(w);
    expect(code(await redeem({ code: malformed.code, slug: w.slug, state: 'x' }))).toBe('SUPPORT_HANDOFF_INVALID');
    expect(code(await redeem({ code: malformed.code, slug: w.slug, state: malformed.state }))).toBe('SUPPORT_HANDOFF_INVALID');

    const late = await issued(w);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + (HANDOFF_TTL_SECONDS + 1) * 1000);
    try {
      expect(code(await redeem({ code: late.code, slug: w.slug, state: late.state }))).toBe('SUPPORT_HANDOFF_INVALID');
    } finally {
      clock.mockRestore();
    }
  });

  it('asks again when spent: a level removed, a portal switched off, sessions ended', async () => {
    const removed = await world();
    const before = await issued(removed);
    const del = await inject({
      method: 'DELETE',
      url: `/api/v1/tenant/workspace/members/${removed.membershipId}/grants/${removed.appId}`,
      headers: auth(removed.ownerToken),
    });
    expect(del.statusCode, del.body).toBe(200);
    const noLevel = await redeem({ code: before.code, slug: removed.slug, state: before.state });
    expect(noLevel.statusCode).toBe(403);
    expect(code(noLevel)).toBe('SUPPORT_PORTAL_NO_LEVEL');

    const off = await world();
    const pending = await issued(off);
    await inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${off.appId}/support-portal`,
      headers: auth(off.ownerToken),
      payload: { enabled: false },
    });
    const disabled = await redeem({ code: pending.code, slug: off.slug, state: pending.state });
    expect(disabled.statusCode).toBe(403);
    expect(code(disabled)).toBe('SUPPORT_PORTAL_DISABLED');

    const ended = await world();
    const live = await issued(ended);
    const out = await inject({ method: 'POST', url: '/api/v1/tenant/auth/sign-out-everywhere', headers: auth(ended.agentToken) });
    expect(out.statusCode).toBe(200);
    expect(code(await redeem({ code: live.code, slug: ended.slug, state: live.state }))).toBe('SUPPORT_HANDOFF_INVALID');
  });

  it('is issued only to a browser session, and only for a portal the caller can use', async () => {
    const w = await world();
    const { binding } = portalState();

    const { rawToken } = await operatorTokensService.mint({ tenantUserId: (await prisma.tenantMembership.findFirstOrThrow({
      where: { tenantId: w.tenantId, role: 'OWNER' },
      select: { tenantUserId: true },
    })).tenantUserId, tenantId: w.tenantId, name: 'script', scopes: ['read'] });
    expect((await issue(rawToken, w.slug, binding)).statusCode).toBe(401);

    const mcp = await operatorMcpOAuthToken(app, w.ownerToken, w.tenantId, MCP_WRITE_SCOPE);
    expect((await issue(mcp, w.slug, binding)).statusCode).toBe(401);

    // No level on the other Application.
    const other = await issue(w.agentToken, w.otherSlug, binding);
    expect(other.statusCode).toBe(403);
    expect(code(other)).toBe('SUPPORT_PORTAL_NO_LEVEL');
    // Not even its name.
    expect((other.json() as { error: { details?: unknown } }).error.details).toBeUndefined();
    // Someone from another workspace learns nothing about the slug.
    const stranger = await signUp(`stranger-${w.slug}@example.com`);
    const unknown = await issue(stranger, w.slug, binding);
    expect(unknown.statusCode).toBe(404);
    expect(code(unknown)).toBe('SUPPORT_PORTAL_NOT_FOUND');
    // The binding is the portal's hash, nothing else.
    expect((await issue(w.agentToken, w.slug, 'short')).statusCode).toBe(400);
  });

  it('does not give the portal session a second factor the account does not have', async () => {
    const w = await world({ secondFactor: false });
    const { code: c, state } = await issued(w);
    const r = await redeem({ code: c, slug: w.slug, state });
    expect(r.statusCode).toBe(200);
    const token = (r.json().data as { accessToken: string }).accessToken;
    const claims = verifyTenantAccessToken(token) as unknown as Record<string, unknown>;
    expect(Object.keys(claims).sort()).toEqual(['exp', 'iat', 'rol', 'sid', 'sub', 'tid', 'typ']);
    const portal = await inject({ method: 'GET', url: `/api/v1/tenant/applications/${w.appId}/support-portal`, headers: auth(token) });
    expect(portal.statusCode).toBe(403);
    expect(code(portal)).toBe('SUPPORT_MFA_REQUIRED');
  });
});
