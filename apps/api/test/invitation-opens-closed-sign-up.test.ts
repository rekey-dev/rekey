/**
 * A team invitation is a way in while sign-up is closed: for the invited
 * address only, once, and with the address verified only when the token is the
 * one that was emailed. The inviter also holds a token (the API returns it),
 * so that one must never vouch for somebody else's mailbox.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { emailService } from '../src/modules/email/email.service.js';
import { emailedInviteToken } from '../src/modules/organizations/invitation-token.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { as, endUser, invite, orgApp, type OrgApp } from './organization-fixtures.js';

operatorsConfirmTheirEmail();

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

async function configure(o: OrgApp, patch: Record<string, unknown>): Promise<void> {
  const row = await prisma.application.findUniqueOrThrow({ where: { id: o.applicationId } });
  await prisma.application.update({
    where: { id: o.applicationId },
    data: { authConfig: { ...(row.authConfig as object), ...patch } as never },
  });
}

async function closedApp(tag: string, patch: Record<string, unknown> = {}): Promise<OrgApp> {
  const o = await orgApp(app, tag);
  await configure(o, { signupMode: 'invite_only', signupEnabled: false, ...patch });
  return o;
}

const publishableKey = async (o: OrgApp): Promise<string> =>
  (await prisma.application.findUniqueOrThrow({ where: { id: o.applicationId } })).publicKey;

async function signUp(o: OrgApp, email: string, invitationToken?: string, key = o.key) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/sign-up',
    headers: { authorization: `Bearer ${key}` },
    payload: { email, password: 'pw-one-two-three', ...(invitationToken !== undefined && { invitationToken }) },
  });
}

const accountOf = (o: OrgApp, email: string) =>
  prisma.endUser.findUnique({
    where: { applicationId_email: { applicationId: o.applicationId, email } },
    include: { organizationMemberships: true },
  });

async function expectClosed(o: OrgApp, email: string, token: string): Promise<void> {
  const refused = await signUp(o, email, token);
  const withoutToken = await signUp(o, email);
  expect(refused.statusCode).toBe(403);
  expect(refused.json().error.code).toBe('SIGNUP_DISABLED');
  expect({ ...refused.json().error, requestId: null }).toEqual({ ...withoutToken.json().error, requestId: null });
}

describe('signing up with a team invitation while sign-up is closed', () => {
  it('creates a verified account in the team at the invited role from the emailed token', async () => {
    const o = await closedApp('inv-in');
    const { token, invitation } = await invite(app, o, o.owner, 'guest@example.com', 'ADMIN');
    const res = await signUp(o, 'Guest@Example.com', emailedInviteToken(token), await publishableKey(o));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().data.endUser.emailVerified).toBe(true);

    const account = await accountOf(o, 'guest@example.com');
    expect(account!.organizationMemberships).toMatchObject([{ organizationId: o.organizationId, role: 'ADMIN' }]);
    const spent = await prisma.organizationInvitation.findUniqueOrThrow({ where: { id: invitation.id } });
    expect(spent.acceptedById).toBe(account!.id);
  });

  it('puts the emailed form in the link, and the plain form in the response', async () => {
    const o = await closedApp('inv-forms', { appUrl: 'https://app.example.test' });
    const spy = vi.spyOn(emailService, 'dispatch').mockResolvedValue({ kind: 'sent', messageId: 'm', via: 'pool' } as never);
    const { token } = await invite(app, o, o.owner, 'forms@example.com');
    expect(token).not.toContain('.');
    const link = new URL(String(spy.mock.calls[0]![0].variables.inviteUrl));
    const res = await signUp(o, 'forms@example.com', link.searchParams.get('token')!);
    expect(res.json().data.endUser.emailVerified).toBe(true);
  });

  it("does not verify the address from the inviter's copy of the token", async () => {
    const o = await closedApp('inv-copy');
    const { token } = await invite(app, o, o.owner, 'victim@example.com');
    for (const forged of [`${token}.`, `${token}.AAAA`]) {
      const res = await signUp(o, 'victim@example.com', forged);
      expect(res.statusCode).toBe(201);
      expect(res.json().data.endUser.emailVerified).toBe(false);
      await prisma.endUser.delete({ where: { id: res.json().data.endUser.id } });
      await prisma.organizationInvitation.updateMany({ data: { acceptedAt: null, acceptedById: null } });
    }
    const res = await signUp(o, 'victim@example.com', token);
    expect(res.json().data.endUser.emailVerified).toBe(false);
  });

  it('holds the session back from an unproven address when verification is required, and still joins the team', async () => {
    const o = await closedApp('inv-gate', { requireEmailVerification: true });
    const plain = await invite(app, o, o.owner, 'plain@example.com');
    const held = await signUp(o, 'plain@example.com', plain.token);
    expect(held.json().error.code).toBe('EMAIL_NOT_VERIFIED');
    expect((await accountOf(o, 'plain@example.com'))!.organizationMemberships).toHaveLength(1);

    const mailed = await invite(app, o, o.owner, 'mailed@example.com');
    const admitted = await signUp(o, 'mailed@example.com', emailedInviteToken(mailed.token));
    expect(admitted.statusCode).toBe(201);
  });

  it('refuses a token issued to another address exactly like a sign-up without one', async () => {
    const o = await closedApp('inv-other');
    const { token } = await invite(app, o, o.owner, 'invited@example.com');
    await expectClosed(o, 'someone-else@example.com', emailedInviteToken(token));
    expect(await accountOf(o, 'someone-else@example.com')).toBeNull();
    const still = await signUp(o, 'invited@example.com', emailedInviteToken(token));
    expect(still.statusCode).toBe(201);
  });

  it('refuses an unknown, expired, revoked or used token, and one from another product', async () => {
    const o = await closedApp('inv-dead');
    const other = await orgApp(app, 'inv-elsewhere');
    await expectClosed(o, 'dead@example.com', 'not-a-token');

    const expired = await invite(app, o, o.owner, 'dead@example.com');
    await prisma.organizationInvitation.update({
      where: { id: expired.invitation.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await expectClosed(o, 'dead@example.com', emailedInviteToken(expired.token));

    const revoked = await invite(app, o, o.owner, 'dead@example.com');
    await app.inject({
      method: 'POST',
      url: `/api/v1/users/me/organizations/${o.organizationId}/invitations/${revoked.invitation.id}/revoke`,
      headers: as(o, o.owner),
    });
    await expectClosed(o, 'dead@example.com', emailedInviteToken(revoked.token));

    const foreign = await invite(app, other, other.owner, 'dead@example.com');
    await expectClosed(o, 'dead@example.com', emailedInviteToken(foreign.token));

    const used = await invite(app, o, o.owner, 'dead@example.com');
    expect((await signUp(o, 'dead@example.com', emailedInviteToken(used.token))).statusCode).toBe(201);
    await prisma.endUser.deleteMany({ where: { applicationId: o.applicationId, email: 'dead@example.com' } });
    await expectClosed(o, 'dead@example.com', emailedInviteToken(used.token));
  });

  it('leaves the invitation pending when the account cannot be created', async () => {
    const o = await orgApp(app, 'inv-taken');
    await endUser(app, o, 'taken@example.com');
    const { token, invitation } = await invite(app, o, o.owner, 'taken@example.com');
    await configure(o, { signupMode: 'invite_only', signupEnabled: false });
    const res = await signUp(o, 'taken@example.com', emailedInviteToken(token));
    expect(res.json().error.code).toBe('EMAIL_ALREADY_EXISTS');
    const row = await prisma.organizationInvitation.findUniqueOrThrow({ where: { id: invitation.id } });
    expect(row.acceptedAt).toBeNull();
  });

  it("does not tell the inviter's copy whether the address has an account when verification is required", async () => {
    const o = await orgApp(app, 'inv-oracle');
    await endUser(app, o, 'member@example.com');
    const known = await invite(app, o, o.owner, 'member@example.com');
    const unknown = await invite(app, o, o.owner, 'nobody@example.com');
    await configure(o, { signupMode: 'invite_only', signupEnabled: false, requireEmailVerification: true });
    const key = await publishableKey(o);
    const a = (await signUp(o, 'member@example.com', known.token, key)).json().error;
    const b = (await signUp(o, 'nobody@example.com', unknown.token, key)).json().error;
    expect({ ...a, requestId: null }).toEqual({ ...b, requestId: null });
    expect(a.code).toBe('EMAIL_NOT_VERIFIED');
  });

  it('admits one of two simultaneous sign-ups with the same token', async () => {
    const o = await closedApp('inv-race');
    const { token } = await invite(app, o, o.owner, 'race@example.com');
    const both = await Promise.all([1, 2].map(() => signUp(o, 'race@example.com', emailedInviteToken(token))));
    expect(both.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect((await accountOf(o, 'race@example.com'))!.organizationMemberships).toHaveLength(1);
  });

  it("opens secret_only to a browser, but not the product's email domain rules", async () => {
    const o = await closedApp('inv-domain', { signupMode: 'secret_only', signupRestrictions: { blockedDomains: ['blocked.test'] } });
    const key = await publishableKey(o);
    const fine = await invite(app, o, o.owner, 'fine@example.com');
    expect((await signUp(o, 'fine@example.com', emailedInviteToken(fine.token), key)).statusCode).toBe(201);
    const blocked = await invite(app, o, o.owner, 'a@blocked.test');
    const res = await signUp(o, 'a@blocked.test', emailedInviteToken(blocked.token), key);
    expect(res.json().error.code).toBe('SIGNUP_EMAIL_DOMAIN_NOT_ALLOWED');
  });

  it('signs up normally, without joining, when sign-up is open and the token is not usable', async () => {
    const o = await orgApp(app, 'inv-open');
    const { token } = await invite(app, o, o.owner, 'invited@example.com');
    const res = await signUp(o, 'walk-in@example.com', emailedInviteToken(token));
    expect(res.statusCode).toBe(201);
    expect(res.json().data.endUser.emailVerified).toBe(false);
    expect((await accountOf(o, 'walk-in@example.com'))!.organizationMemberships).toHaveLength(0);
  });
});
