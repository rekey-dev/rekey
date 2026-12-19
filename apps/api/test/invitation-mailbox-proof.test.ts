/**
 * Signing up with a workspace invitation confirms the new account's address
 * only when the link was the one emailed to that address.
 *
 * The inviter is shown the invitation token, so the token alone proves nothing
 * about the mailbox. The emailed link also carries a second secret (`mbx`)
 * nobody else is shown, and only that one confirms the address.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { invalidateOperatorAuth } from '../src/lib/operator-auth-cache.js';
import { emailService } from '../src/modules/email/email.service.js';

describe('an emailed workspace invitation confirms the address it was sent to', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  let n = 0;
  const PASSWORD = 'pw-one-two-three';

  async function invite(opts: { mailed: boolean }): Promise<{ email: string; token: string; proof: string | null }> {
    const tag = `mbx-${++n}-${Math.random().toString(36).slice(2, 7)}`;
    const owner = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `owner-${tag}@example.com`, password: PASSWORD, workspaceName: 'Owner Co' },
    });
    expect(owner.statusCode, owner.body).toBe(201);
    const session = owner.json().data as { accessToken: string; user: { id: string } };
    await prisma.tenantUser.update({ where: { id: session.user.id }, data: { emailVerified: true } });
    invalidateOperatorAuth(session.user.id);

    const dispatch = vi
      .spyOn(emailService, 'dispatchSystem')
      .mockResolvedValue(opts.mailed ? { kind: 'sent', messageId: 'm', via: 'default_resend' } : { kind: 'no_transport' });
    const email = `agent-${tag}@example.com`;
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/workspace/invitations',
      headers: { authorization: `Bearer ${session.accessToken}` },
      payload: { email, role: 'MEMBER' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const mail = dispatch.mock.calls.map((c) => c[0]).find((m) => m.eventKey === 'workspace_invitation' && m.to === email);
    expect(mail).toBeDefined();
    const proof = new URL(String(mail!.variables.inviteUrl)).searchParams.get('mbx');
    dispatch.mockRestore();
    return { email, token: (created.json().data as { token: string }).token, proof };
  }

  const signUp = async (email: string, token: string, mailboxProof?: string) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email, password: PASSWORD, inviteKey: token, ...(mailboxProof !== undefined && { mailboxProof }) },
    });
    expect(r.statusCode, r.body).toBe(201);
    const id = (r.json().data as { user: { id: string } }).user.id;
    return (await prisma.tenantUser.findUniqueOrThrow({ where: { id }, select: { emailVerified: true } })).emailVerified;
  };

  it('the emailed link confirms the address', async () => {
    const { email, token, proof } = await invite({ mailed: true });
    expect(proof).toMatch(/^[\w-]+$/);
    expect(await signUp(email, token, proof!)).toBe(true);
  });

  it('the token alone, or with a proof it was not sent, leaves the address unconfirmed', async () => {
    const bare = await invite({ mailed: true });
    expect(await signUp(bare.email, bare.token)).toBe(false);

    const forged = await invite({ mailed: true });
    expect(await signUp(forged.email, forged.token, 'not-the-emailed-proof')).toBe(false);
  });

  it('an invitation that was never emailed confirms nothing, whatever the link carries', async () => {
    const { email, token, proof } = await invite({ mailed: false });
    // The link was built, but the mail did not go out, so its proof was withdrawn.
    expect(proof).not.toBeNull();
    expect(await signUp(email, token, proof!)).toBe(false);
  });
});
