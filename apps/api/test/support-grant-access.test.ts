/**
 * What a workspace MEMBER holding a support-level grant (`APP_SUPPORT`,
 * `APP_SUPPORT_SENIOR`) reaches on an Application.
 *
 * The levels are admitted by tagged action, not by scope, so the cases that
 * matter are the walls: the portal switch, the second factor, the reason, the
 * actions a level does not hold, every untagged write, and a token standing
 * in for a session. One block holds the older grant roles to what they could
 * do before the levels existed.
 *
 * `world()` invites a plain MEMBER and gives them the level afterwards: a
 * member of the workspace who also helps in the portal. The last block covers
 * the other kind of membership, the support agent: someone invited with a
 * support level and nothing else, whose account the operator panel and API
 * refuse outside its own routes and its Application.
 */

import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { accessScope, accessibleApplicationIds, applicationAccess } from '../src/lib/access-context.js';
import { invalidateMembershipAuth } from '../src/lib/operator-auth-cache.js';
import { UNRESTRICTED } from '../src/lib/operator-scopes.js';
import { defaultInvitationExpiry, generateInvitationToken, hashInvitationToken } from '../src/lib/tenant-invitations.js';
import { operatorTokensService } from '../src/modules/tenant-auth/operator-tokens.service.js';
import { tenantWorkspacesService } from '../src/modules/tenant-workspaces/tenant-workspaces.service.js';
import { lockMembership } from '../src/modules/tenant-workspaces/membership-lock.js';
import { operatorMcpOAuthService } from '../src/modules/tenant-mcp/oauth.service.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { operatorMcpOAuthToken } from './operator-mcp-oauth-token.js';
import { waitForSecurityEvents } from './wait-for-security-events.js';

operatorsConfirmTheirEmail();

type GrantRole = 'APP_ADMIN' | 'APP_BILLING' | 'APP_VIEWER' | 'APP_SUPPORT' | 'APP_SUPPORT_SENIOR';

interface World {
  ownerToken: string;
  memberToken: string;
  memberUserId: string;
  membershipId: string;
  tenantId: string;
  appId: string;
  otherAppId: string;
  slug: string;
  endUserId: string;
}

describe('support-level grants', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  let n = 0;
  let currentIp = '10.97.0.1';
  function inject(opts: Record<string, unknown>) {
    return app.inject({ remoteAddress: currentIp, ...opts } as never);
  }
  const auth = (token: string, reason?: string) => ({
    authorization: `Bearer ${token}`,
    ...(reason !== undefined && { 'x-rekey-support-reason': encodeURIComponent(reason) }),
  });

  async function signUp(email: string, workspaceName: string): Promise<string> {
    const r = await inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email, password: 'pw-one-two-three', workspaceName },
    });
    expect(r.statusCode).toBe(201);
    return (r.json().data as { accessToken: string }).accessToken;
  }

  /**
   * A workspace with two apps, one end-user, and a MEMBER holding `role` on the first app.
   *
   * `joins` says how they got it. `member` (the default): invited as a plain
   * MEMBER, given the level afterwards. `agent`: invited with the level on the
   * invitation, accepted from an account that already owns a workspace.
   * `agent-sign-up`: the same invitation, used to sign up, so this is the
   * account's only workspace.
   */
  async function world(
    role: GrantRole,
    opts: {
      enabled?: boolean;
      secondFactor?: boolean;
      config?: Record<string, unknown>;
      joins?: 'member' | 'agent' | 'agent-sign-up';
    } = {},
  ): Promise<World> {
    const joins = opts.joins ?? 'member';
    currentIp = `10.97.${++n}.1`;
    const tag = `sup-${n}-${Math.random().toString(36).slice(2, 7)}`;
    const ownerToken = await signUp(`owner-${tag}@example.com`, 'Support Co');
    const inviteeToken = joins === 'agent-sign-up' ? null : await signUp(`agent-${tag}@example.com`, 'Agent Own Co');

    const mkApp = async (suffix: string): Promise<string> => {
      const r = await inject({
        method: 'POST',
        url: '/api/v1/tenant/applications',
        headers: auth(ownerToken),
        payload: { name: `App ${suffix}`, slug: `${tag}-${suffix}` },
      });
      expect(r.statusCode).toBe(201);
      return (r.json().data as { id: string }).id;
    };
    const appId = await mkApp('a');
    const otherAppId = await mkApp('b');

    const inv = await inject({
      method: 'POST',
      url: '/api/v1/tenant/workspace/invitations',
      headers: auth(ownerToken),
      payload: {
        email: `agent-${tag}@example.com`,
        role: 'MEMBER',
        ...(joins !== 'member' && { appGrants: [{ applicationId: appId, role }] }),
      },
    });
    expect(inv.statusCode).toBe(201);
    const invitationToken = (inv.json().data as { token: string }).token;
    const joined =
      inviteeToken === null
        ? await inject({
            method: 'POST',
            url: '/api/v1/tenant/auth/sign-up',
            payload: { email: `agent-${tag}@example.com`, password: 'pw-one-two-three', inviteKey: invitationToken },
          })
        : await inject({
            method: 'POST',
            url: '/api/v1/tenant/invitations/accept',
            headers: auth(inviteeToken),
            payload: { token: invitationToken },
          });
    expect(joined.statusCode, joined.body).toBe(inviteeToken === null ? 201 : 200);
    const memberToken = (joined.json().data as { accessToken: string }).accessToken;

    const member = await prisma.tenantUser.findUniqueOrThrow({
      where: { email: `agent-${tag}@example.com` },
      select: { id: true },
    });
    const application = await prisma.application.findUniqueOrThrow({ where: { id: appId }, select: { tenantId: true } });
    const membership = await prisma.tenantMembership.findUniqueOrThrow({
      where: { tenantUserId_tenantId: { tenantUserId: member.id, tenantId: application.tenantId } },
      select: { id: true },
    });

    if (joins === 'member') {
      const grant = await inject({
        method: 'PUT',
        url: `/api/v1/tenant/workspace/members/${membership.id}/grants`,
        headers: auth(ownerToken),
        payload: { applicationId: appId, role },
      });
      expect(grant.statusCode).toBe(200);
    }

    if (opts.enabled !== false) {
      const saved = await inject({
        method: 'PUT',
        url: `/api/v1/tenant/applications/${appId}/support-portal`,
        headers: auth(ownerToken),
        payload: { enabled: true, ...opts.config },
      });
      expect(saved.statusCode).toBe(200);
    }
    if (opts.secondFactor !== false) {
      // The row the second-factor check reads. Its secret is never used here.
      await prisma.tenantMfaCredential.create({
        data: { tenantUserId: member.id, secretCiphertext: 'x', backupCodesCiphertext: 'x', enrolledAt: new Date() },
      });
    }

    const eu = await inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${appId}/end-users`,
      headers: auth(ownerToken),
      payload: { email: `customer-${tag}@example.com`, password: 'pw-one-two-three' },
    });
    expect(eu.statusCode).toBe(201);

    return {
      ownerToken,
      memberToken,
      memberUserId: member.id,
      membershipId: membership.id,
      tenantId: application.tenantId,
      appId,
      otherAppId,
      slug: `${tag}-a`,
      endUserId: (eu.json().data as { id: string }).id,
    };
  }

  const appUrl = (w: World, rest = '') => `/api/v1/tenant/applications/${w.appId}${rest}`;
  const euUrl = (w: World, rest = '') => appUrl(w, `/end-users/${w.endUserId}${rest}`);
  const code = (r: { json(): unknown }) => (r.json() as { error?: { code?: string } }).error?.code;

  it('reaches nothing while the support portal is off, which is the default', async () => {
    const w = await world('APP_SUPPORT', { enabled: false });
    const list = await inject({ method: 'GET', url: appUrl(w, '/end-users'), headers: auth(w.memberToken) });
    expect(list.statusCode).toBe(403);
    expect(code(list)).toBe('SUPPORT_PORTAL_DISABLED');
    const unlock = await inject({ method: 'POST', url: euUrl(w, '/unlock'), headers: auth(w.memberToken, 'ticket 1') });
    expect(code(unlock)).toBe('SUPPORT_PORTAL_DISABLED');
  });

  it('is refused without a second factor unless the Application turns that rule off', async () => {
    const strict = await world('APP_SUPPORT', { secondFactor: false });
    const refused = await inject({ method: 'GET', url: appUrl(strict, '/end-users'), headers: auth(strict.memberToken) });
    expect(refused.statusCode).toBe(403);
    expect(code(refused)).toBe('SUPPORT_MFA_REQUIRED');

    const relaxed = await world('APP_SUPPORT', { secondFactor: false, config: { requireMfa: false } });
    const allowed = await inject({ method: 'GET', url: appUrl(relaxed, '/end-users'), headers: auth(relaxed.memberToken) });
    expect(allowed.statusCode).toBe(200);
  });

  it('the member list tells an owner who the two-factor rule refuses, and a plain member nothing about it', async () => {
    const w = await world('APP_SUPPORT', { secondFactor: false });
    const hasSecondFactor = async (token: string): Promise<unknown> => {
      const r = await inject({ method: 'GET', url: '/api/v1/tenant/workspace/members?limit=100', headers: auth(token) });
      expect(r.statusCode).toBe(200);
      const row = (r.json().data as { items: Array<Record<string, unknown>> }).items.find(
        (m) => m.tenantUserId === w.memberUserId,
      );
      expect(row).toBeDefined();
      return row!.hasSecondFactor;
    };
    const portal = async (): Promise<string | undefined> =>
      code(await inject({ method: 'GET', url: appUrl(w, '/end-users'), headers: auth(w.memberToken) }));

    // No factor: the list says so, and the portal refuses for that reason.
    expect(await hasSecondFactor(w.ownerToken)).toBe(false);
    expect(await portal()).toBe('SUPPORT_MFA_REQUIRED');
    // A plain member listing the roster is not told about a colleague's account.
    expect(await hasSecondFactor(w.memberToken)).toBeUndefined();

    // A passkey alone counts, on both sides.
    await prisma.tenantWebAuthnCredential.create({
      data: { tenantUserId: w.memberUserId, credentialId: `cred-${w.membershipId}`, publicKey: 'x' },
    });
    expect(await hasSecondFactor(w.ownerToken)).toBe(true);
    expect(await portal()).toBeUndefined();
  });

  it('needs a reason for an action, and records the action with it before it runs', async () => {
    const w = await world('APP_SUPPORT');
    const bare = await inject({ method: 'POST', url: euUrl(w, '/unlock'), headers: auth(w.memberToken) });
    expect(bare.statusCode).toBe(400);
    expect(code(bare)).toBe('SUPPORT_REASON_REQUIRED');

    const done = await inject({ method: 'POST', url: euUrl(w, '/unlock'), headers: auth(w.memberToken, 'Kunde gesperrt, Ticket 42') });
    expect(done.statusCode).toBe(200);

    const events = await prisma.securityEvent.findMany({
      where: { applicationId: w.appId, type: 'operator.support_action', actorId: w.memberUserId },
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.subjectEndUserId).toBe(w.endUserId);
    expect(events[0]!.metadata).toMatchObject({
      action: 'sign-in.unlock',
      level: 'APP_SUPPORT',
      reason: 'Kunde gesperrt, Ticket 42',
    });
  });

  it('adds a note without a separate reason, since the note is itself the record of why', async () => {
    const w = await world('APP_SUPPORT');
    // Past the reason gate to the note handler, which answers that this
    // customer has no open case.
    const note = await inject({
      method: 'POST',
      url: euUrl(w, '/support/notes'),
      headers: auth(w.memberToken),
      payload: { body: 'Called about a locked account' },
    });
    expect(code(note)).toBe('SUPPORT_CASE_NOT_OPEN');
  });

  it('runs without a reason when the Application does not require one', async () => {
    const w = await world('APP_SUPPORT', { config: { requireReason: false } });
    const done = await inject({ method: 'POST', url: euUrl(w, '/unlock'), headers: auth(w.memberToken) });
    expect(done.statusCode).toBe(200);
  });

  it('holds only the actions its level is given, and a refusal is recorded', async () => {
    const agent = await world('APP_SUPPORT');
    const ban = await inject({
      method: 'POST',
      url: euUrl(agent, '/ban'),
      headers: auth(agent.memberToken, 'abuse'),
      payload: { reason: 'abuse' },
    });
    expect(ban.statusCode).toBe(403);
    expect(code(ban)).toBe('SUPPORT_ACTION_NOT_ALLOWED');
    const user = await prisma.endUser.findUniqueOrThrow({ where: { id: agent.endUserId }, select: { bannedAt: true } });
    expect(user.bannedAt).toBeNull();
    const denied = await prisma.securityEvent.findMany({
      where: { applicationId: agent.appId, type: 'operator.support_action_denied', actorId: agent.memberUserId },
    });
    expect(denied).toHaveLength(1);
    expect(denied[0]!.metadata).toMatchObject({ action: 'ban', code: 'SUPPORT_ACTION_NOT_ALLOWED' });

    const senior = await world('APP_SUPPORT_SENIOR');
    const seniorBan = await inject({
      method: 'POST',
      url: euUrl(senior, '/ban'),
      headers: auth(senior.memberToken, 'abuse'),
      payload: { reason: 'abuse' },
    });
    expect(seniorBan.statusCode).toBe(200);
  });

  it('adds credits with the grant-credits action, and cannot take them away', async () => {
    const w = await world('APP_SUPPORT_SENIOR');
    const grant = (payload: Record<string, unknown>) =>
      inject({ method: 'POST', url: euUrl(w, '/credits/grant'), headers: auth(w.memberToken, 'goodwill'), payload });

    const added = await grant({ amount: 50 });
    expect(added.statusCode).toBe(201);
    expect((added.json().data as { balance: number }).balance).toBe(50);

    const removed = await grant({ amount: -50, reason: 'ADJUST' });
    expect(removed.statusCode).toBe(403);
    expect(code(removed)).toBe('SUPPORT_ACTION_NOT_ALLOWED');
    const booked = await grant({ amount: 50, reason: 'REFUND' });
    expect(booked.statusCode).toBe(403);

    const after = await grant({ amount: 1 });
    expect((after.json().data as { balance: number }).balance).toBe(51);
  });

  it('follows the lists an owner saves', async () => {
    const w = await world('APP_SUPPORT', { config: { agentActions: ['ban'] } });
    const unlock = await inject({ method: 'POST', url: euUrl(w, '/unlock'), headers: auth(w.memberToken, 'r') });
    expect(code(unlock)).toBe('SUPPORT_ACTION_NOT_ALLOWED');
    const ban = await inject({
      method: 'POST',
      url: euUrl(w, '/ban'),
      headers: auth(w.memberToken, 'r'),
      payload: { reason: 'abuse' },
    });
    expect(ban.statusCode).toBe(200);
  });

  it('is closed to every write and configuration read that carries no support action', async () => {
    const w = await world('APP_SUPPORT_SENIOR');
    const h = auth(w.memberToken, 'r');
    const attempts: Array<[string, string, unknown?]> = [
      ['PATCH', euUrl(w), { role: 'admin' }],
      ['POST', appUrl(w, '/end-users'), { email: 'new@example.com', password: 'pw-one-two-three' }],
      ['DELETE', euUrl(w)],
      ['GET', appUrl(w)],
      ['GET', appUrl(w, '/api-keys')],
      ['PUT', appUrl(w, '/support-portal'), { enabled: true, agentActions: ['ban'] }],
      ['POST', appUrl(w, '/support-capabilities'), { name: 'diagnostics.debug' }],
      ['PUT', appUrl(w, '/profile-schema'), { fields: [] }],
    ];
    for (const [method, url, payload] of attempts) {
      const r = await inject({ method, url, headers: h, ...(payload !== undefined && { payload }) });
      expect([403, 404], `${method} ${url} answered ${r.statusCode}`).toContain(r.statusCode);
    }
    const stillUser = await prisma.endUser.findUniqueOrThrow({ where: { id: w.endUserId }, select: { role: true } });
    expect(stillUser.role).toBe('user');

    const other = await inject({ method: 'GET', url: `/api/v1/tenant/applications/${w.otherAppId}/end-users`, headers: h });
    expect(other.statusCode).toBe(404);
    const activity = await inject({ method: 'GET', url: `/api/v1/tenant/security-events?applicationId=${w.appId}`, headers: h });
    expect(activity.statusCode).toBe(403);
  });

  it('sees an Application in the list as its name only', async () => {
    const w = await world('APP_SUPPORT');
    const list = await inject({ method: 'GET', url: '/api/v1/tenant/applications', headers: auth(w.memberToken) });
    expect(list.statusCode).toBe(200);
    const rows = (list.json().data as { items: Array<Record<string, unknown>> }).items;
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!).sort()).toEqual(['access', 'createdAt', 'environment', 'id', 'name', 'slug', 'tenantId']);
  });

  it('works only from a session: a personal access token is refused', async () => {
    const w = await world('APP_SUPPORT_SENIOR');
    const session = await inject({ method: 'GET', url: appUrl(w, '/payments'), headers: auth(w.memberToken) });
    expect(session.statusCode).toBe(200);

    // Minting needs OWNER or ADMIN, so this is the token of someone who was
    // one when they made it and is a MEMBER with a support grant now.
    const { tenantId } = await prisma.application.findUniqueOrThrow({ where: { id: w.appId }, select: { tenantId: true } });
    const { rawToken } = await operatorTokensService.mint({
      tenantUserId: w.memberUserId,
      tenantId,
      name: 'script',
      scopes: ['read'],
    });
    const byToken = await inject({ method: 'GET', url: appUrl(w, '/payments'), headers: auth(rawToken) });
    expect(byToken.statusCode).toBe(403);
    expect(code(byToken)).toBe('SUPPORT_SESSION_REQUIRED');
  });

  it('answers the portal address only when the portal is on, and only to someone with access', async () => {
    const off = await world('APP_SUPPORT', { enabled: false });
    const hidden = await inject({ method: 'GET', url: `/api/v1/support-portal/config/${off.slug}` });
    expect(hidden.statusCode).toBe(404);
    // Someone who holds a level is told the portal is switched off, not that it does not exist.
    const switchedOff = await inject({
      method: 'GET',
      url: `/api/v1/tenant/support-portal/resolve?slug=${off.slug}`,
      headers: auth(off.memberToken),
    });
    expect(switchedOff.statusCode).toBe(403);
    expect(code(switchedOff)).toBe('SUPPORT_PORTAL_DISABLED');

    const w = await world('APP_SUPPORT', { config: { name: 'Help desk' } });
    const look = await inject({ method: 'GET', url: `/api/v1/support-portal/config/${w.slug}` });
    expect(look.statusCode).toBe(200);
    expect(look.json().data).toMatchObject({ slug: w.slug, name: 'Help desk' });

    const found = await inject({
      method: 'GET',
      url: `/api/v1/tenant/support-portal/resolve?slug=${w.slug}`,
      headers: auth(w.memberToken),
    });
    expect(found.statusCode).toBe(200);
    expect(found.json().data).toMatchObject({ applicationId: w.appId, activeWorkspace: true });

    const stranger = await signUp(`stranger-${w.slug}@example.com`, 'Elsewhere');
    const notTheirs = await inject({
      method: 'GET',
      url: `/api/v1/tenant/support-portal/resolve?slug=${w.slug}`,
      headers: auth(stranger),
    });
    expect(notTheirs.statusCode).toBe(404);

    const mine = await inject({ method: 'GET', url: appUrl(w, '/support-portal'), headers: auth(w.memberToken) });
    expect(mine.statusCode).toBe(200);
    const viewer = (mine.json().data as { viewer: { level: string; actions: string[] } }).viewer;
    expect(viewer.level).toBe('APP_SUPPORT');
    expect(viewer.actions).toContain('devices.release');
    expect(viewer.actions).not.toContain('ban');
  });

  describe('who may use the portal', () => {
    /** The portal's binding and the state behind it. */
    const portalState = (): { state: string; binding: string } => {
      const state = randomBytes(32).toString('base64url');
      return { state, binding: createHash('sha256').update(state).digest('base64url') };
    };
    const resolve = (token: string, slug: string) =>
      inject({ method: 'GET', url: `/api/v1/tenant/support-portal/resolve?slug=${slug}`, headers: auth(token) });
    const issue = (token: string, slug: string, binding: string) =>
      inject({ method: 'POST', url: '/api/v1/tenant/support-portal/handoff', headers: auth(token), payload: { slug, binding } });
    const redeem = (payload: { code: string; slug: string; state: string }) =>
      inject({ method: 'POST', url: '/api/v1/tenant/auth/support-handoff', payload });
    const dropGrant = async (w: World) => {
      const r = await inject({ method: 'DELETE', url: `/api/v1/tenant/workspace/members/${w.membershipId}/grants/${w.appId}`, headers: auth(w.ownerToken) });
      expect(r.statusCode, r.body).toBe(200);
    };

    /** What finding the portal, asking for a code and spending it answer, in one line. */
    async function answers(token: string, slug: string): Promise<string> {
      const found = await resolve(token, slug);
      const { state, binding } = portalState();
      const issued = await issue(token, slug, binding);
      const parts = [`resolve ${found.statusCode === 200 ? 'ok' : code(found)}`, `issue ${issued.statusCode === 200 ? 'ok' : code(issued)}`];
      if (issued.statusCode === 200) {
        const spent = await redeem({ code: (issued.json().data as { code: string }).code, slug, state });
        parts.push(`redeem ${spent.statusCode === 200 ? 'ok' : code(spent)}`);
      }
      return parts.join(', ');
    }

    it('is an owner, an admin, a full-access grant or a support level, and nobody else, for every step', async () => {
      const allowed = 'resolve ok, issue ok, redeem ok';
      const refused = 'resolve SUPPORT_PORTAL_NO_LEVEL, issue SUPPORT_PORTAL_NO_LEVEL';

      const support = await world('APP_SUPPORT');
      expect(await answers(support.memberToken, support.slug)).toBe(allowed);
      expect(await answers(support.ownerToken, support.slug)).toBe(allowed);
      // A level on one Application is nothing on another in the same workspace.
      expect(await answers(support.memberToken, `${support.slug.slice(0, -2)}-b`)).toBe(refused);

      const agent = await world('APP_SUPPORT_SENIOR', { joins: 'agent-sign-up' });
      expect(await answers(agent.memberToken, agent.slug)).toBe(allowed);
      const fullAccess = await world('APP_ADMIN');
      expect(await answers(fullAccess.memberToken, fullAccess.slug)).toBe(allowed);

      // A view-only or billing grant reaches no support action, so no portal.
      const viewer = await world('APP_VIEWER');
      expect(await answers(viewer.memberToken, viewer.slug)).toBe(refused);
      const billing = await world('APP_BILLING');
      expect(await answers(billing.memberToken, billing.slug)).toBe(refused);

      // No grant at all, then the grandfathered workspace-wide read: it reads, and acts on nothing.
      await dropGrant(viewer);
      expect(await answers(viewer.memberToken, viewer.slug)).toBe(refused);
      await prisma.tenantMembership.update({ where: { id: viewer.membershipId }, data: { legacyWorkspaceRead: true } });
      invalidateMembershipAuth({ operatorId: viewer.memberUserId, membershipId: viewer.membershipId });
      expect(await answers(viewer.memberToken, viewer.slug)).toBe(refused);

      // An admin holds no grant and needs none.
      await dropGrant(billing);
      const promoted = await inject({
        method: 'PATCH',
        url: `/api/v1/tenant/workspace/members/${billing.membershipId}`,
        headers: auth(billing.ownerToken),
        payload: { role: 'ADMIN' },
      });
      expect(promoted.statusCode, promoted.body).toBe(200);
      expect(await answers(billing.memberToken, billing.slug)).toBe(allowed);

      // Someone from another workspace learns nothing about the slug.
      expect(await answers(viewer.ownerToken, support.slug)).toBe('resolve SUPPORT_PORTAL_NOT_FOUND, issue SUPPORT_PORTAL_NOT_FOUND');
    });

    it('asks the same rule again when a code is spent', async () => {
      const w = await world('APP_SUPPORT');
      const { state, binding } = portalState();
      const issued = await issue(w.memberToken, w.slug, binding);
      expect(issued.statusCode).toBe(200);
      // Lowered to a view-only grant between asking and spending.
      const lowered = await inject({
        method: 'PUT',
        url: `/api/v1/tenant/workspace/members/${w.membershipId}/grants`,
        headers: auth(w.ownerToken),
        payload: { applicationId: w.appId, role: 'APP_VIEWER' },
      });
      expect(lowered.statusCode).toBe(200);
      const spent = await redeem({ code: (issued.json().data as { code: string }).code, slug: w.slug, state });
      expect(spent.statusCode).toBe(403);
      expect(code(spent)).toBe('SUPPORT_PORTAL_NO_LEVEL');
    });

    it('tells a member who may not use it nothing about the Application, whether its portal is on or off', async () => {
      const w = await world('APP_VIEWER', { enabled: false });
      const refusal = async (): Promise<unknown> => {
        const r = await resolve(w.memberToken, w.slug);
        expect(r.statusCode).toBe(403);
        const { code: c, message, fix, details } = (r.json() as { error: Record<string, unknown> }).error;
        return { code: c, message, fix, details };
      };
      const whileOff = await refusal();
      expect(whileOff).toMatchObject({ code: 'SUPPORT_PORTAL_NO_LEVEL', details: undefined });
      expect(JSON.stringify(whileOff)).not.toContain('App a');
      const on = await inject({
        method: 'PUT',
        url: appUrl(w, '/support-portal'),
        headers: auth(w.ownerToken),
        payload: { enabled: true },
      });
      expect(on.statusCode).toBe(200);
      expect(await refusal()).toEqual(whileOff);

      // Someone who may use it is told it is off, with the title its sign-in page shows.
      const titled = await inject({
        method: 'PUT',
        url: appUrl(w, '/support-portal'),
        headers: auth(w.ownerToken),
        payload: { enabled: false, name: 'Help desk' },
      });
      expect(titled.statusCode).toBe(200);
      const off = await resolve(w.ownerToken, w.slug);
      expect(off.statusCode).toBe(403);
      expect((off.json() as { error: { code: string; details: unknown } }).error).toMatchObject({
        code: 'SUPPORT_PORTAL_DISABLED',
        details: { portalName: 'Help desk' },
      });
    });
  });

  it('finds a customer by exact id, and the activity log by who acted', async () => {
    const w = await world('APP_SUPPORT');
    const byId = await inject({
      method: 'GET',
      url: appUrl(w, `/end-users?search=${w.endUserId}`),
      headers: auth(w.memberToken),
    });
    expect(byId.statusCode).toBe(200);
    expect((byId.json().data as { items: Array<{ id: string }> }).items.map((u) => u.id)).toEqual([w.endUserId]);

    await inject({ method: 'POST', url: euUrl(w, '/unlock'), headers: auth(w.memberToken, 'ticket 7') });
    const log = await inject({
      method: 'GET',
      url: `/api/v1/tenant/security-events?applicationId=${w.appId}&actorId=${w.memberUserId}`,
      headers: auth(w.ownerToken),
    });
    expect(log.statusCode).toBe(200);
    const items = (log.json().data as { items: Array<{ actorId: string; type: string }> }).items;
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((e) => e.actorId === w.memberUserId)).toBe(true);
    expect(items.map((e) => e.type)).toContain('operator.support_action');
  });

  describe('the older grant roles are untouched', () => {
    it('a view-only grant still cannot act, and gains no support action', async () => {
      const w = await world('APP_VIEWER');
      const unlock = await inject({ method: 'POST', url: euUrl(w, '/unlock'), headers: auth(w.memberToken, 'r') });
      expect(unlock.statusCode).toBe(403);
      expect(code(unlock)).toBe('APP_ACCESS_DENIED');
    });

    it('a full-access grant acts with no reason, no second factor and the portal off', async () => {
      const w = await world('APP_ADMIN', { enabled: false, secondFactor: false });
      const unlock = await inject({ method: 'POST', url: euUrl(w, '/unlock'), headers: auth(w.memberToken) });
      expect(unlock.statusCode).toBe(200);
      const recorded = await prisma.securityEvent.count({
        where: { applicationId: w.appId, type: 'operator.support_action' },
      });
      expect(recorded).toBe(0);
    });
  });

  describe('a support agent: invited with a support level and nothing else', () => {
    const membersUrl = '/api/v1/tenant/workspace/members?limit=5';
    const kindUrl = (w: World) => `/api/v1/tenant/workspace/members/${w.membershipId}/kind`;
    const grantsUrl = (w: World) => `/api/v1/tenant/workspace/members/${w.membershipId}/grants`;
    const kindOf = async (w: World) =>
      (await prisma.tenantMembership.findUniqueOrThrow({ where: { id: w.membershipId }, select: { kind: true } })).kind;
    const setKind = (w: World, token: string, kind: 'STANDARD' | 'SUPPORT') =>
      inject({ method: 'PUT', url: kindUrl(w), headers: auth(token), payload: { kind } });
    const mine = async (token: string) =>
      (await inject({ method: 'GET', url: '/api/v1/tenant/support-portal/mine', headers: auth(token) })).json().data as {
        supportOnly: boolean;
        portals: Array<{ slug: string; name: string; enabled: boolean }>;
      };

    it('is a support membership whether the invitation is accepted or used to sign up, and a plain invitation is not', async () => {
      const accepted = await world('APP_SUPPORT', { joins: 'agent' });
      expect(await kindOf(accepted)).toBe('SUPPORT');
      const signedUp = await world('APP_SUPPORT_SENIOR', { joins: 'agent-sign-up' });
      expect(await kindOf(signedUp)).toBe('SUPPORT');
      // Given the level after joining: a workspace member who also helps in the portal.
      expect(await kindOf(await world('APP_SUPPORT'))).toBe('STANDARD');
      // A level beside the support one on the invitation is a workspace member too.
      expect(await kindOf(await world('APP_VIEWER', { joins: 'agent' }))).toBe('STANDARD');

      const me = await inject({ method: 'GET', url: '/api/v1/tenant/auth/me', headers: auth(signedUp.memberToken) });
      expect(me.statusCode).toBe(200);
      expect((me.json().data as { memberships: unknown[] }).memberships).toMatchObject([
        { tenantId: signedUp.tenantId, role: 'MEMBER', kind: 'SUPPORT' },
      ]);
    });

    it('reaches its own account and its Application, and nothing else in the workspace', async () => {
      const w = await world('APP_SUPPORT', { joins: 'agent-sign-up' });
      const h = auth(w.memberToken);
      const before = await prisma.tenant.count();
      const refused: Array<[string, string, unknown?]> = [
        ['GET', membersUrl],
        ['GET', '/api/v1/tenant/workspace/limits'],
        ['GET', '/api/v1/tenant/applications'],
        ['POST', '/api/v1/tenant/applications', { name: 'Mine', slug: `mine-${w.slug}` }],
        // A static route beside the per-Application ones, and a URL the router
        // reads as the collection root: neither is under one Application.
        ['GET', `/api/v1/tenant/applications/check-slug?slug=mine-${w.slug}`],
        ['GET', '/api/v1/tenant/applications/#'],
        ['POST', '/api/v1/tenant/workspace/', { name: 'A workspace of my own' }],
      ];
      for (const [method, url, payload] of refused) {
        const r = await inject({ method, url, headers: h, ...(payload !== undefined && { payload }) });
        expect(r.statusCode, `${method} ${url}`).toBe(403);
        expect(code(r), `${method} ${url}`).toBe('SUPPORT_PORTAL_ONLY');
      }
      expect(await prisma.tenant.count()).toBe(before);

      // The two writes that were tried are in the owner's log; the reads are not.
      const logged = await waitForSecurityEvents(
        { tenantId: w.tenantId, type: 'operator.support_membership_denied', actorId: w.memberUserId },
        { atLeast: 2 },
      );
      // A plugin root is registered with and without its trailing slash.
      expect(logged.map((e) => (e.metadata as { route: string }).route.replace(/\/$/, '')).sort()).toEqual([
        'POST /api/v1/tenant/applications',
        'POST /api/v1/tenant/workspace',
      ]);

      expect((await inject({ method: 'GET', url: '/api/v1/tenant/auth/me', headers: h })).statusCode).toBe(200);
      expect(await mine(w.memberToken)).toMatchObject({
        supportOnly: true,
        portals: [{ slug: w.slug, name: 'App a Support', enabled: true }],
        elsewhere: [],
      });
      expect((await inject({ method: 'GET', url: appUrl(w, '/end-users'), headers: h })).statusCode).toBe(200);
    });

    it('stays closed when its last grant is removed', async () => {
      const w = await world('APP_SUPPORT', { joins: 'agent-sign-up' });
      const removed = await inject({ method: 'DELETE', url: `${grantsUrl(w)}/${w.appId}`, headers: auth(w.ownerToken) });
      expect(removed.statusCode).toBe(200);

      expect(await kindOf(w)).toBe('SUPPORT');
      const members = await inject({ method: 'GET', url: membersUrl, headers: auth(w.memberToken) });
      expect(code(members)).toBe('SUPPORT_PORTAL_ONLY');
      const workspace = await inject({
        method: 'POST',
        url: '/api/v1/tenant/workspace/',
        headers: auth(w.memberToken),
        payload: { name: 'A workspace of my own' },
      });
      expect(code(workspace)).toBe('SUPPORT_PORTAL_ONLY');
      expect(await mine(w.memberToken)).toMatchObject({ supportOnly: true, portals: [], elsewhere: [] });
      const customers = await inject({ method: 'GET', url: appUrl(w, '/end-users'), headers: auth(w.memberToken) });
      expect(customers.statusCode).toBe(404);
    });

    it('cannot be given another level or another role', async () => {
      const w = await world('APP_SUPPORT', { joins: 'agent' });
      const grant = await inject({
        method: 'PUT',
        url: grantsUrl(w),
        headers: auth(w.ownerToken),
        payload: { applicationId: w.otherAppId, role: 'APP_VIEWER' },
      });
      expect(grant.statusCode).toBe(409);
      expect(code(grant)).toBe('SUPPORT_MEMBERSHIP_GRANT_ROLE');
      expect(await prisma.applicationGrant.count({ where: { tenantMembershipId: w.membershipId } })).toBe(1);

      const senior = await inject({
        method: 'PUT',
        url: grantsUrl(w),
        headers: auth(w.ownerToken),
        payload: { applicationId: w.otherAppId, role: 'APP_SUPPORT_SENIOR' },
      });
      expect(senior.statusCode).toBe(200);

      const role = await inject({
        method: 'PATCH',
        url: `/api/v1/tenant/workspace/members/${w.membershipId}`,
        headers: auth(w.ownerToken),
        payload: { role: 'ADMIN' },
      });
      expect(role.statusCode).toBe(409);
      expect(code(role)).toBe('SUPPORT_MEMBERSHIP_ROLE');
      const row = await prisma.tenantMembership.findUniqueOrThrow({ where: { id: w.membershipId } });
      expect(row.role).toBe('MEMBER');
    });

    it('is converted to a workspace member and back by an owner, and by nobody below admin', async () => {
      const w = await world('APP_SUPPORT', { joins: 'agent' });

      const opened = await setKind(w, w.ownerToken, 'STANDARD');
      expect(opened.statusCode).toBe(200);
      expect(opened.json().data).toMatchObject({ membershipId: w.membershipId, kind: 'STANDARD' });
      const members = await inject({ method: 'GET', url: membersUrl, headers: auth(w.memberToken) });
      expect(members.statusCode).toBe(200);

      // Now a MEMBER like any other: it cannot convert anyone, itself included.
      const self = await setKind(w, w.memberToken, 'SUPPORT');
      expect(self.statusCode).toBe(403);
      expect(code(self)).toBe('TENANT_ROLE_INSUFFICIENT');

      const viewer = await inject({
        method: 'PUT',
        url: grantsUrl(w),
        headers: auth(w.ownerToken),
        payload: { applicationId: w.otherAppId, role: 'APP_VIEWER' },
      });
      expect(viewer.statusCode).toBe(200);
      const blocked = await setKind(w, w.ownerToken, 'SUPPORT');
      expect(blocked.statusCode).toBe(409);
      expect(code(blocked)).toBe('SUPPORT_MEMBERSHIP_HAS_OTHER_GRANTS');
      expect(await kindOf(w)).toBe('STANDARD');

      await inject({ method: 'DELETE', url: `${grantsUrl(w)}/${w.otherAppId}`, headers: auth(w.ownerToken) });
      const closed = await setKind(w, w.ownerToken, 'SUPPORT');
      expect(closed.statusCode).toBe(200);
      const again = await inject({ method: 'GET', url: membersUrl, headers: auth(w.memberToken) });
      expect(code(again)).toBe('SUPPORT_PORTAL_ONLY');

      const logged = await waitForSecurityEvents(
        { tenantId: w.tenantId, type: 'workspace.member_kind_changed' },
        { atLeast: 2 },
      );
      expect(logged.map((e) => (e.metadata as { to: string }).to).sort()).toEqual(['STANDARD', 'SUPPORT']);
    });

    const rpc = (token: string) =>
      inject({
        method: 'POST',
        url: '/api/v1/tenant/mcp',
        headers: auth(token),
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });

    /** A workspace member with a working personal access token and a connected MCP client. */
    async function memberWithCredentials(): Promise<{ w: World; rawToken: string; mcpToken: string }> {
      const w = await world('APP_SUPPORT', { joins: 'agent' });
      expect((await setKind(w, w.ownerToken, 'STANDARD')).statusCode).toBe(200);
      const mcpToken = await operatorMcpOAuthToken(app, w.memberToken, w.tenantId, 'mcp:operator:read');
      const { rawToken } = await operatorTokensService.mint({
        tenantUserId: w.memberUserId,
        tenantId: w.tenantId,
        name: 'script',
        scopes: ['read'],
      });
      expect((await rpc(mcpToken)).statusCode).toBe(200);
      expect((await rpc(rawToken)).statusCode).toBe(200);
      return { w, rawToken, mcpToken };
    }

    it('loses its personal access tokens and MCP clients for the workspace on conversion, for good', async () => {
      const { w, rawToken, mcpToken } = await memberWithCredentials();
      const theirsHere = { tenantUserId: w.memberUserId, tenantId: w.tenantId };
      // A token for the workspace they own is not this workspace's to revoke.
      const own = await prisma.tenantMembership.findFirstOrThrow({
        where: { tenantUserId: w.memberUserId, role: 'OWNER' },
        select: { tenantId: true },
      });
      const elsewhere = await operatorTokensService.mint({
        tenantUserId: w.memberUserId,
        tenantId: own.tenantId,
        name: 'own workspace',
        scopes: ['read'],
      });

      expect((await setKind(w, w.ownerToken, 'SUPPORT')).statusCode).toBe(200);

      expect(await prisma.tenantApiToken.count({ where: { ...theirsHere, revokedAt: null } })).toBe(0);
      expect(await prisma.tenantMcpRefreshToken.count({ where: { ...theirsHere, revokedAt: null } })).toBe(0);
      expect(await prisma.tenantApiToken.count({ where: { id: elsewhere.token.id, revokedAt: null } })).toBe(1);
      const [changed] = await waitForSecurityEvents(
        { tenantId: w.tenantId, type: 'workspace.member_kind_changed', actorType: 'operator' },
        { atLeast: 2 },
      ).then((events) => events.filter((e) => (e.metadata as { to: string }).to === 'SUPPORT'));
      expect(changed!.metadata).toMatchObject({ revokedApiTokens: 1, revokedMcpGrants: 1 });

      // The token is gone, not dormant. The access token the MCP client still
      // holds cannot be recalled, and is refused for what the membership is.
      expect((await inject({ method: 'GET', url: appUrl(w, '/payments'), headers: auth(rawToken) })).statusCode).toBe(401);
      expect(code(await rpc(mcpToken))).toBe('SUPPORT_PORTAL_ONLY');

      // Converting back restores the member, and none of the credentials.
      expect((await setKind(w, w.ownerToken, 'STANDARD')).statusCode).toBe(200);
      expect((await inject({ method: 'GET', url: membersUrl, headers: auth(w.memberToken) })).statusCode).toBe(200);
      expect((await rpc(rawToken)).statusCode).toBe(401);
      expect(await prisma.tenantMcpRefreshToken.count({ where: { ...theirsHere, revokedAt: null } })).toBe(0);
    });

    it('is refused with a personal access token and with an MCP client, however they came to exist', async () => {
      const { w, rawToken, mcpToken } = await memberWithCredentials();
      // Conversion revokes both, so no route leaves a support agent holding
      // either. The three places a credential is admitted refuse them all the
      // same: written straight to the row, as nothing in the product does.
      await prisma.tenantMembership.update({ where: { id: w.membershipId }, data: { kind: 'SUPPORT' } });
      invalidateMembershipAuth({ operatorId: w.memberUserId, membershipId: w.membershipId });

      const attempts = [
        await inject({ method: 'GET', url: appUrl(w, '/payments'), headers: auth(rawToken) }),
        await rpc(rawToken),
        await rpc(mcpToken),
      ];
      for (const r of attempts) {
        expect(r.statusCode).toBe(403);
        expect(code(r)).toBe('SUPPORT_PORTAL_ONLY');
      }
      const logged = await waitForSecurityEvents(
        { tenantId: w.tenantId, type: 'operator.support_membership_denied', actorId: w.memberUserId },
        { atLeast: 3 },
      );
      expect(logged.map((e) => (e.metadata as { via: string }).via).sort()).toEqual(['mcp', 'mcp', 'token']);

      // And none can be made for one: not a token by the service, not an MCP
      // grant from a session in a workspace where the same person is a member.
      await expect(
        operatorTokensService.mint({ tenantUserId: w.memberUserId, tenantId: w.tenantId, name: 'again', scopes: ['read'] }),
      ).rejects.toMatchObject({ statusCode: 403, code: 'SUPPORT_PORTAL_ONLY' });
    });

    it('cannot connect an MCP client to the workspace from a session in another workspace', async () => {
      const w = await world('APP_SUPPORT', { joins: 'agent' });
      const own = await prisma.tenantMembership.findFirstOrThrow({
        where: { tenantUserId: w.memberUserId, role: 'OWNER' },
        select: { tenantId: true },
      });
      const switched = await inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/switch-workspace',
        headers: auth(w.memberToken),
        payload: { tenantId: own.tenantId },
      });
      const inOwn = (switched.json().data as { accessToken: string }).accessToken;

      const redirectUri = 'https://client.example/callback';
      const registered = await inject({
        method: 'POST',
        url: '/api/v1/tenant/mcp/oauth/register',
        payload: { redirect_uris: [redirectUri] },
      });
      const consent = (tenantId: string) =>
        inject({
          method: 'POST',
          url: '/api/v1/tenant/mcp/oauth/grant',
          headers: auth(inOwn),
          payload: {
            client_id: (registered.json() as { client_id: string }).client_id,
            redirect_uri: redirectUri,
            code_challenge: 'x'.repeat(43),
            code_challenge_method: 'S256',
            scope: 'mcp:operator:read',
            tenant_id: tenantId,
            approve: true,
          },
        });

      // A member there, a support agent here: the session is admitted, the
      // workspace named in the body is what gets refused.
      const refused = await consent(w.tenantId);
      expect(refused.statusCode).toBe(403);
      expect(code(refused)).toBe('SUPPORT_PORTAL_ONLY');
      expect(await prisma.tenantOAuthAuthCode.count({ where: { tenantUserId: w.memberUserId, tenantId: w.tenantId } })).toBe(0);

      const allowed = await consent(own.tenantId);
      expect(allowed.statusCode).toBe(200);
    });

    it('cannot create a workspace even when the service is called directly', async () => {
      const w = await world('APP_SUPPORT', { joins: 'agent-sign-up' });
      const before = await prisma.tenant.count();
      await expect(
        tenantWorkspacesService.createWorkspaceForUser({
          tenantUserId: w.memberUserId,
          name: 'A workspace of my own',
          actorEmail: 'agent@example.com',
        }),
      ).rejects.toMatchObject({ statusCode: 403, code: 'SUPPORT_PORTAL_ONLY' });
      expect(await prisma.tenant.count()).toBe(before);
    });

    it('works as usual in a workspace it owns, and is closed again on switching back', async () => {
      const w = await world('APP_SUPPORT', { joins: 'agent' });
      const own = await prisma.tenantMembership.findFirstOrThrow({
        where: { tenantUserId: w.memberUserId, role: 'OWNER' },
        select: { tenantId: true, kind: true },
      });
      expect(own.kind).toBe('STANDARD');
      const switchTo = async (token: string, tenantId: string): Promise<string> => {
        const r = await inject({
          method: 'POST',
          url: '/api/v1/tenant/auth/switch-workspace',
          headers: auth(token),
          payload: { tenantId },
        });
        expect(r.statusCode, r.body).toBe(200);
        return (r.json().data as { accessToken: string }).accessToken;
      };

      const inOwn = await switchTo(w.memberToken, own.tenantId);
      expect((await inject({ method: 'GET', url: membersUrl, headers: auth(inOwn) })).statusCode).toBe(200);
      const created = await inject({
        method: 'POST',
        url: '/api/v1/tenant/applications',
        headers: auth(inOwn),
        payload: { name: 'Own app', slug: `own-${w.slug}` },
      });
      expect(created.statusCode).toBe(201);
      // An owner somewhere is not a support agent and nothing else.
      const second = await inject({
        method: 'POST',
        url: '/api/v1/tenant/workspace/',
        headers: auth(inOwn),
        payload: { name: 'Second of my own' },
      });
      expect(second.statusCode).toBe(200);

      const back = await switchTo(inOwn, w.tenantId);
      expect(code(await inject({ method: 'GET', url: membersUrl, headers: auth(back) }))).toBe('SUPPORT_PORTAL_ONLY');
      expect((await inject({ method: 'GET', url: appUrl(w, '/end-users'), headers: auth(back) })).statusCode).toBe(200);
    });

    it('manages its own account: a second factor, a passkey, the confirmation email', async () => {
      // The support portal asks for a second factor by default, so an agent
      // who cannot add one is an agent who cannot work.
      const w = await world('APP_SUPPORT', { joins: 'agent-sign-up', secondFactor: false });
      const h = auth(w.memberToken);
      const own: Array<[string, string, Record<string, unknown>]> = [
        ['POST', '/api/v1/tenant/auth/mfa/setup', {}],
        ['POST', '/api/v1/tenant/auth/passkeys/register/start', { password: 'pw-one-two-three' }],
        ['POST', '/api/v1/tenant/auth/resend-verification', {}],
      ];
      // Passkey ceremonies need the panel's WebAuthn identity, which the suite leaves unset.
      process.env.PANEL_WEBAUTHN_RP_ID = 'panel.test.invalid';
      process.env.PANEL_WEBAUTHN_RP_ORIGINS = 'https://panel.test.invalid';
      try {
        for (const [method, url, payload] of own) {
          const r = await inject({ method, url, headers: h, payload });
          expect(r.statusCode, `${method} ${url}: ${r.body}`).toBeLessThan(300);
        }
      } finally {
        delete process.env.PANEL_WEBAUTHN_RP_ID;
        delete process.env.PANEL_WEBAUTHN_RP_ORIGINS;
      }
    });

    describe('what the membership is stays what it was invited or converted as', () => {
      const ownerOf = async (w: World) =>
        (
          await prisma.tenantMembership.findFirstOrThrow({
            where: { tenantId: w.tenantId, role: 'OWNER' },
            select: { tenantUserId: true },
          })
        ).tenantUserId;
      const membershipOf = (w: World) =>
        prisma.tenantMembership.findUniqueOrThrow({
          where: { id: w.membershipId },
          select: { role: true, kind: true, applicationGrants: { select: { applicationId: true, role: true } } },
        });

      /**
       * An invitation to someone who is already in the workspace. The API
       * refuses to send one, so this is the one that was sent before they
       * joined another way.
       */
      async function earlierInvitation(
        w: World,
        role: 'OWNER' | 'ADMIN' | 'MEMBER',
        appGrants: Array<{ applicationId: string; role: GrantRole }> = [],
      ): Promise<string> {
        const raw = generateInvitationToken();
        const member = await prisma.tenantUser.findUniqueOrThrow({ where: { id: w.memberUserId }, select: { email: true } });
        await prisma.tenantInvitation.create({
          data: {
            tenantId: w.tenantId,
            invitedById: await ownerOf(w),
            email: member.email,
            role,
            tokenHash: hashInvitationToken(raw),
            expiresAt: defaultInvitationExpiry(),
            appGrants: { create: appGrants },
          },
        });
        return raw;
      }
      const accept = (w: World, token: string) =>
        inject({ method: 'POST', url: '/api/v1/tenant/invitations/accept', headers: auth(w.memberToken), payload: { token } });

      it('accepting an owner or admin invitation does not promote a support agent', async () => {
        const w = await world('APP_SUPPORT', { joins: 'agent' });
        for (const role of ['ADMIN', 'OWNER'] as const) {
          const accepted = await accept(w, await earlierInvitation(w, role));
          expect(accepted.statusCode, accepted.body).toBe(200);
          const data = accepted.json().data as { accessToken: string; membership: { role: string; kind: string } };
          expect(data.membership).toMatchObject({ role: 'MEMBER', kind: 'SUPPORT' });
          expect(await membershipOf(w)).toMatchObject({ role: 'MEMBER', kind: 'SUPPORT' });
          // The session it hands back is a support agent's, like the one before.
          expect(code(await inject({ method: 'GET', url: membersUrl, headers: auth(data.accessToken) }))).toBe(
            'SUPPORT_PORTAL_ONLY',
          );
          expect(
            (await inject({ method: 'GET', url: `/api/v1/tenant/applications/${w.otherAppId}/end-users`, headers: auth(data.accessToken) }))
              .statusCode,
          ).toBe(404);
        }
      });

      it('an invitation gives a support agent its support levels and none of its other levels', async () => {
        const w = await world('APP_SUPPORT', { joins: 'agent' });
        const third = await inject({
          method: 'POST',
          url: '/api/v1/tenant/applications',
          headers: auth(w.ownerToken),
          payload: { name: 'App c', slug: `${w.slug}-c` },
        });
        const thirdAppId = (third.json().data as { id: string }).id;
        const accepted = await accept(
          w,
          await earlierInvitation(w, 'MEMBER', [
            { applicationId: w.otherAppId, role: 'APP_ADMIN' },
            { applicationId: thirdAppId, role: 'APP_SUPPORT_SENIOR' },
          ]),
        );
        expect(accepted.statusCode, accepted.body).toBe(200);
        const row = await membershipOf(w);
        expect(row.kind).toBe('SUPPORT');
        expect(row.applicationGrants.sort((a, b) => a.role.localeCompare(b.role))).toEqual([
          { applicationId: w.appId, role: 'APP_SUPPORT' },
          { applicationId: thirdAppId, role: 'APP_SUPPORT_SENIOR' },
        ]);
      });

      it('an invitation for a support agent stays one when it is sent again with its apps cleared', async () => {
        currentIp = `10.97.${++n}.1`;
        const tag = `kept-${n}-${Math.random().toString(36).slice(2, 7)}`;
        const ownerToken = await signUp(`owner-${tag}@example.com`, 'Support Co');
        const created = await inject({
          method: 'POST',
          url: '/api/v1/tenant/applications',
          headers: auth(ownerToken),
          payload: { name: 'App', slug: tag },
        });
        const appId = (created.json().data as { id: string }).id;
        const sent = await inject({
          method: 'POST',
          url: '/api/v1/tenant/workspace/invitations',
          headers: auth(ownerToken),
          payload: { email: `agent-${tag}@example.com`, role: 'MEMBER', appGrants: [{ applicationId: appId, role: 'APP_SUPPORT' }] },
        });
        expect(sent.statusCode, sent.body).toBe(201);
        const invitation = (sent.json().data as { invitation: { id: string; kind: string } }).invitation;
        expect(invitation.kind).toBe('SUPPORT');
        const resend = (appGrants: unknown[]) =>
          inject({
            method: 'POST',
            url: `/api/v1/tenant/workspace/invitations/${invitation.id}/resend`,
            headers: auth(ownerToken),
            payload: { appGrants },
          });

        // It cannot be turned into an invitation for anything else.
        const widened = await resend([{ applicationId: appId, role: 'APP_ADMIN' }]);
        expect(widened.statusCode).toBe(409);
        expect(code(widened)).toBe('SUPPORT_MEMBERSHIP_GRANT_ROLE');

        const cleared = await resend([]);
        expect(cleared.statusCode, cleared.body).toBe(200);
        const again = cleared.json().data as { token: string; kind: string; appGrants: unknown[] };
        expect(again).toMatchObject({ kind: 'SUPPORT', appGrants: [] });

        const joined = await inject({
          method: 'POST',
          url: '/api/v1/tenant/auth/sign-up',
          payload: { email: `agent-${tag}@example.com`, password: 'pw-one-two-three', inviteKey: again.token },
        });
        expect(joined.statusCode, joined.body).toBe(201);
        const agentToken = (joined.json().data as { accessToken: string }).accessToken;
        // A support agent with nothing to reach, not a member of the workspace.
        expect(await mine(agentToken)).toMatchObject({ supportOnly: true, portals: [], elsewhere: [] });
        expect(code(await inject({ method: 'GET', url: membersUrl, headers: auth(agentToken) }))).toBe('SUPPORT_PORTAL_ONLY');
      });

      it('an owner or admin cannot be made a support agent', async () => {
        const w = await world('APP_SUPPORT');
        const promoted = await inject({
          method: 'PATCH',
          url: `/api/v1/tenant/workspace/members/${w.membershipId}`,
          headers: auth(w.ownerToken),
          payload: { role: 'ADMIN' },
        });
        expect(promoted.statusCode).toBe(200);
        const refused = await setKind(w, w.ownerToken, 'SUPPORT');
        expect(refused.statusCode).toBe(409);
        expect(code(refused)).toBe('SUPPORT_MEMBERSHIP_ROLE');
        expect(await membershipOf(w)).toMatchObject({ role: 'ADMIN', kind: 'STANDARD' });
      });

      it('two changes made at the same moment never leave a support agent with a role or a level it cannot hold', async () => {
        const w = await world('APP_SUPPORT');
        const reset = async (): Promise<void> => {
          await prisma.applicationGrant.deleteMany({ where: { tenantMembershipId: w.membershipId, applicationId: w.otherAppId } });
          await prisma.tenantMembership.update({ where: { id: w.membershipId }, data: { role: 'MEMBER', kind: 'STANDARD' } });
        };
        const toSupport = () =>
          tenantWorkspacesService.setMemberKind({
            tenantId: w.tenantId,
            membershipId: w.membershipId,
            actorRole: 'OWNER',
            kind: 'SUPPORT',
          });
        // Each of these is allowed on a workspace member and refused on a
        // support agent, and makes the member one who cannot become an agent.
        // So whichever of a pair commits first, the other must be refused.
        const conflicting = [
          () =>
            tenantWorkspacesService.changeMemberRole({
              tenantId: w.tenantId,
              membershipId: w.membershipId,
              actorRole: 'OWNER',
              newRole: 'ADMIN',
            }),
          () =>
            tenantWorkspacesService.setMemberGrant({
              tenantId: w.tenantId,
              membershipId: w.membershipId,
              applicationId: w.otherAppId,
              role: 'APP_ADMIN',
            }),
        ];
        for (const other of conflicting) {
          for (let round = 0; round < 6; round += 1) {
            await reset();
            // Alternate which request is issued first.
            const pair = round % 2 === 0 ? [toSupport(), other()] : [other(), toSupport()];
            const settled = await Promise.allSettled(pair);
            expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
            const refusal = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult;
            expect(refusal.reason).toMatchObject({ statusCode: 409 });

            const row = await membershipOf(w);
            const holdsOnlySupportLevels = row.applicationGrants.every((g) => g.role.startsWith('APP_SUPPORT'));
            expect(row.kind === 'SUPPORT' ? row.role === 'MEMBER' && holdsOnlySupportLevels : true, JSON.stringify(row)).toBe(true);
          }
        }
        await reset();
      });

      it('a token, an MCP code or an MCP refresh token written while a member is being converted is refused, not left behind', async () => {
        const w = await world('APP_SUPPORT');
        const client = await prisma.tenantOAuthClient.create({ data: { redirectUris: ['https://client.example.com/cb'] } });
        const { sessionsInvalidBefore } = await prisma.tenantUser.findUniqueOrThrow({
          where: { id: w.memberUserId },
          select: { sessionsInvalidBefore: true },
        });
        const basis = { sessionsInvalidBefore, refusal: () => new Error('moved on') };
        const theirs = { tenantUserId: w.memberUserId, tenantId: w.tenantId };
        const writes: Record<string, () => Promise<unknown>> = {
          token: () => operatorTokensService.mint({ ...theirs, name: 'script', scopes: ['read'] }),
          'MCP code': () =>
            operatorMcpOAuthService.createAuthCode({
              ...theirs,
              clientId: client.id,
              redirectUri: 'https://client.example.com/cb',
              codeChallenge: 'x'.repeat(43),
              scope: 'mcp:operator:read',
              basis,
            }),
          'MCP refresh token': () =>
            operatorMcpOAuthService.issueTokens({ ...theirs, clientId: client.id, scope: 'mcp:operator:read', grant: { basis } }),
        };
        for (const [what, write] of Object.entries(writes)) {
          await prisma.tenantMembership.update({ where: { id: w.membershipId }, data: { kind: 'STANDARD' } });
          // A conversion, held open on the membership's lock until released.
          let release!: () => void;
          const released = new Promise<void>((r) => (release = r));
          let held!: () => void;
          const holding = new Promise<void>((r) => (held = r));
          const conversion = prisma.$transaction(
            async (tx) => {
              await lockMembership(tx, w.membershipId);
              held();
              await released;
              await tx.tenantMembership.update({ where: { id: w.membershipId }, data: { kind: 'SUPPORT' } });
            },
            { timeout: 15_000 },
          );
          await holding;
          const attempt = write().then(
            () => null,
            (err: unknown) => err as { code?: string; message?: string },
          );
          // A write that does not take the lock finishes while it is held.
          const early = await Promise.race([
            attempt.then(() => 'finished'),
            new Promise<string>((r) => setTimeout(() => r('waiting'), 500)),
          ]);
          release();
          await conversion;
          expect(early, what).toBe('waiting');
          const refusal = await attempt;
          expect(`${refusal?.code ?? ''} ${refusal?.message ?? ''}`, what).toContain('SUPPORT_PORTAL_ONLY');
        }
        expect(await prisma.tenantApiToken.count({ where: { ...theirs, revokedAt: null } })).toBe(0);
        expect(await prisma.tenantOAuthAuthCode.count({ where: theirs })).toBe(0);
        expect(await prisma.tenantMcpRefreshToken.count({ where: theirs })).toBe(0);
      });

      it('the database refuses a support agent that is not a member, and access refuses one that holds another level', async () => {
        const w = await world('APP_SUPPORT_SENIOR', { joins: 'agent' });
        await expect(
          prisma.tenantMembership.update({ where: { id: w.membershipId }, data: { role: 'ADMIN' } }),
        ).rejects.toThrow(/tenant_memberships_support_is_member/);
        await expect(
          prisma.tenantInvitation.create({
            data: {
              tenantId: w.tenantId,
              invitedById: await ownerOf(w),
              email: 'someone@example.com',
              role: 'ADMIN',
              kind: 'SUPPORT',
              tokenHash: hashInvitationToken(generateInvitationToken()),
              expiresAt: defaultInvitationExpiry(),
            },
          }),
        ).rejects.toThrow(/tenant_invitations_support_is_member/);

        // What the service and the lock keep from happening, written straight
        // to the rows: full access to one Application, a view-only grant on
        // the other.
        await prisma.applicationGrant.update({
          where: { tenantMembershipId_applicationId: { tenantMembershipId: w.membershipId, applicationId: w.appId } },
          data: { role: 'APP_ADMIN' },
        });
        await prisma.applicationGrant.create({
          data: { tenantMembershipId: w.membershipId, applicationId: w.otherAppId, role: 'APP_VIEWER' },
        });
        invalidateMembershipAuth({ operatorId: w.memberUserId, membershipId: w.membershipId });
        for (const url of [appUrl(w), appUrl(w, '/api-keys'), `/api/v1/tenant/applications/${w.otherAppId}/end-users`]) {
          const r = await inject({ method: 'GET', url, headers: auth(w.memberToken) });
          expect(r.statusCode, url).toBe(403);
          expect(code(r), url).toBe('SUPPORT_PORTAL_ONLY');
        }

        // The row the constraint makes impossible, as the access decision would meet it.
        const impossible = {
          tenantId: w.tenantId,
          role: 'ADMIN' as const,
          kind: 'SUPPORT' as const,
          membershipId: w.membershipId,
          scopes: UNRESTRICTED,
          operatorUserId: w.memberUserId,
          interactive: true,
        };
        await expect(applicationAccess(impossible, w.otherAppId, 'read')).rejects.toMatchObject({
          statusCode: 403,
          code: 'SUPPORT_PORTAL_ONLY',
        });
        expect(await accessibleApplicationIds(impossible)).toEqual([]);
        expect((await accessScope(impossible)).restricted).toBe(true);
      });
    });
  });
});
