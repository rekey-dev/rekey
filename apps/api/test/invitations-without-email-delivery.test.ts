/**
 * A deployment with no email delivery can still build a team. The inviter is
 * handed the invitation link to pass on, the person they invite joins with
 * it, and nobody is held back for an address they have no way to confirm.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { operatorConfirmation } from '../src/modules/tenant-auth/operator-confirmation.js';

const PASSWORD = 'pw-one-two-three';

describe('inviting people when no email can be sent', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.spyOn(operatorConfirmation, 'ways').mockReturnValue({ mail: false, provider: false, handoff: false });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const tag = (): string => Math.random().toString(36).slice(2, 8);
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  async function owner(t: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `owner-${t}@example.com`, password: PASSWORD, workspaceName: `WS ${t}` },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json().data as { accessToken: string }).accessToken;
  }

  it('a workspace owner invites a colleague, who joins from the link and gets to work', async () => {
    const t = tag();
    const ownerToken = await owner(t);
    const invited = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/workspace/invitations',
      headers: bearer(ownerToken),
      payload: { email: `colleague-${t}@example.com`, role: 'ADMIN' },
    });
    expect(invited.statusCode, invited.body).toBe(201);
    const invitation = invited.json().data as { token: string; emailSent: boolean };
    expect(invitation.emailSent).toBe(false);
    expect(invitation.token.length).toBeGreaterThan(20);

    const joined = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `colleague-${t}@example.com`, password: PASSWORD, inviteKey: invitation.token },
    });
    expect(joined.statusCode, joined.body).toBe(201);
    const colleague = (joined.json().data as { accessToken: string }).accessToken;
    expect((await prisma.tenantUser.findFirstOrThrow({ where: { email: `colleague-${t}@example.com` } })).emailVerified).toBe(false);

    const product = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: bearer(colleague),
      payload: { name: 'Made by the colleague', slug: `c-${t}` },
    });
    expect(product.statusCode, product.body).toBe(201);
    const key = await app.inject({
      method: 'POST',
      url: `/api/v1/tenant/applications/${(product.json().data as { id: string }).id}/api-keys`,
      headers: bearer(colleague),
      payload: { name: 'k', mode: 'live' },
    });
    expect(key.statusCode, key.body).toBe(201);
    const further = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/workspace/invitations',
      headers: bearer(colleague),
      payload: { email: `third-${t}@example.com`, role: 'MEMBER' },
    });
    expect(further.statusCode, further.body).toBe(201);
  });

  it('a customer invites a teammate from the browser, who signs up and joins the team', async () => {
    const t = tag();
    const ownerToken = await owner(t);
    const product = await app
      .inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers: bearer(ownerToken), payload: { name: 'P', slug: `p-${t}` } })
      .then((r) => r.json().data as { id: string; publicKey: string });
    const settings = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${product.id}/auth-config`,
      headers: bearer(ownerToken),
      payload: { organizationsEnabled: true },
    });
    expect(settings.statusCode, settings.body).toBe(200);
    const browser = bearer(product.publicKey);
    const signUp = (email: string) =>
      app
        .inject({ method: 'POST', url: '/api/v1/auth/sign-up', headers: browser, payload: { email, password: PASSWORD } })
        .then((r) => {
          expect(r.statusCode, r.body).toBe(201);
          return (r.json().data as { accessToken: string }).accessToken;
        });

    const founder = await signUp(`founder-${t}@example.com`);
    const team = await app.inject({
      method: 'POST',
      url: '/api/v1/users/me/organizations/',
      headers: { ...browser, 'x-rekey-user-token': founder },
      payload: { name: 'Acme', slug: `acme-${t}` },
    });
    expect(team.statusCode, team.body).toBe(201);
    const teamId = (team.json().data as { organization: { id: string } }).organization.id;

    const invited = await app.inject({
      method: 'POST',
      url: `/api/v1/users/me/organizations/${teamId}/invitations`,
      headers: { ...browser, 'x-rekey-user-token': founder },
      payload: { email: `teammate-${t}@example.com` },
    });
    expect(invited.statusCode, invited.body).toBe(201);
    const invitation = invited.json().data as { token: string; emailSent: boolean };
    expect(invitation.emailSent).toBe(false);

    const teammate = await signUp(`teammate-${t}@example.com`);
    const accepted = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/organizations/accept-invitation',
      headers: { ...browser, 'x-rekey-user-token': teammate },
      payload: { token: invitation.token },
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect((accepted.json().data as { membership: { organizationId: string } }).membership.organizationId).toBe(teamId);
  });
});
