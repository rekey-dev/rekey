/**
 * Signing in with a six-digit code from an email: works once, for ten minutes,
 * only the newest one, and not after five wrong tries. It says nothing about
 * whether an address has an account, and follows the magic link's method
 * switch, sign-up mode, account claiming and MFA step.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { emailService } from '../src/modules/email/email.service.js';
import { mfaService } from '../src/modules/mfa/mfa.service.js';
import { __resetForTests } from '../src/modules/auth/emailed-code.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';
import { endUser, orgApp, type OrgApp } from './organization-fixtures.js';

operatorsConfirmTheirEmail();

const EMAIL = 'sam@example.com';
const TEN_MINUTES = 10 * 60 * 1000;

let app: FastifyInstance;
let o: OrgApp;
let publishable: string;
let mailed: Array<{ to: string; code: string }>;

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

async function configure(patch: Record<string, unknown>): Promise<void> {
  const row = await prisma.application.findUniqueOrThrow({ where: { id: o.applicationId } });
  await prisma.application.update({
    where: { id: o.applicationId },
    data: { authConfig: { ...(row.authConfig as object), ...patch } as never },
  });
}

beforeEach(async () => {
  __resetForTests();
  mailed = [];
  vi.spyOn(emailService, 'dispatch').mockImplementation(async (input) => {
    if (input.eventKey === 'signin_code') mailed.push({ to: input.to, code: String(input.variables.code) });
    return { kind: 'sent', messageId: 'm', via: 'pool' } as never;
  });
  o = await orgApp(app, `code-${Math.random().toString(36).slice(2, 8)}`);
  await configure({ methods: ['password', 'magic_link'] });
  publishable = (await prisma.application.findUniqueOrThrow({ where: { id: o.applicationId } })).publicKey;
});

const post = (path: string, payload: object, key = publishable): Promise<LightMyRequestResponse> =>
  app.inject({
    method: 'POST',
    url: `/api/v1/auth/email-code/${path}`,
    headers: { authorization: `Bearer ${key}` },
    payload,
  });

async function start(email = EMAIL, key = publishable): Promise<string> {
  const before = mailed.length;
  expect((await post('start', { email }, key)).statusCode).toBe(200);
  await vi.waitFor(() => expect(mailed.length).toBe(before + 1));
  return mailed.at(-1)!.code;
}

const verify = (code: string, email = EMAIL, key = publishable) => post('verify', { email, code }, key);
const wrongFor = (code: string): string => (code === '000000' ? '000001' : '000000');
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 100));

function expectRefused(res: LightMyRequestResponse): void {
  expect(res.statusCode).toBe(401);
  expect(res.json().error.code).toBe('SIGN_IN_CODE_INVALID');
}

describe('signing in with an emailed code', () => {
  it('signs in to the account, once, whatever the case and spacing typed', async () => {
    const user = await endUser(app, o, EMAIL);
    const code = await start('Sam@Example.com');
    expect(code).toMatch(/^\d{6}$/);
    expect(mailed[0]!.to).toBe(EMAIL);
    const res = await verify(`${code.slice(0, 3)} ${code.slice(3)}`, 'SAM@example.com');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toMatchObject({ mfaRequired: false, isNewUser: false, endUser: { id: user.id } });
    expect(res.json().data.refreshToken).toBeTruthy();
    expectRefused(await verify(code));
  });

  it('creates a verified account for a new address while sign-up is open', async () => {
    const res = await verify(await start('new@example.com'), 'new@example.com');
    expect(res.json().data).toMatchObject({ isNewUser: true, endUser: { email: 'new@example.com', emailVerified: true } });
  });

  it('survives four wrong tries and dies at the fifth', async () => {
    const first = await start();
    for (let i = 0; i < 4; i += 1) expectRefused(await verify(wrongFor(first)));
    expect((await verify(first)).statusCode).toBe(200);

    const second = await start();
    for (let i = 0; i < 5; i += 1) expectRefused(await verify(wrongFor(second)));
    expectRefused(await verify(second));
  });

  it('stops working after ten minutes', async () => {
    const code = await start();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + TEN_MINUTES + 1000);
    expectRefused(await verify(code));
  });

  it('is replaced by a newer code, and works for no other address or product', async () => {
    const old = await start();
    let fresh = await start();
    while (fresh === old) fresh = await start();
    expectRefused(await verify(old));
    expectRefused(await verify(fresh, 'someone-else@example.com'));
    const elsewhere = await orgApp(app, `code-other-${Math.random().toString(36).slice(2, 8)}`);
    await prisma.application.update({
      where: { id: elsewhere.applicationId },
      data: { authConfig: { methods: ['magic_link'], redirectUrls: [], signupEnabled: true } as never },
    });
    expectRefused(await verify(fresh, EMAIL, elsewhere.key));
    expect((await verify(fresh)).statusCode).toBe(200);
  });

  it('gives an account with two-factor the challenge, not a session', async () => {
    await endUser(app, o, EMAIL);
    await prisma.endUser.updateMany({ where: { email: EMAIL }, data: { emailVerified: true } });
    const code = await start();
    vi.spyOn(mfaService, 'isEnrolled').mockResolvedValue(true);
    const data = (await verify(code)).json().data;
    expect(data).toMatchObject({ mfaRequired: true, mfaChallengeToken: expect.any(String) });
    expect(data).not.toHaveProperty('accessToken');
    expect(data).not.toHaveProperty('refreshToken');
  });

  it('takes an unconfirmed account from whoever registered the address first', async () => {
    await endUser(app, o, EMAIL);
    const res = await verify(await start());
    expect(res.json().data.endUser.emailVerified).toBe(true);
    const row = await prisma.endUser.findFirstOrThrow({ where: { applicationId: o.applicationId, email: EMAIL } });
    expect(row.passwordHash).toBeNull();
  });
});

describe('what the code routes say about an address', () => {
  it('answers a browser alike for a known, unknown and suspended address, mailing only who may sign in', async () => {
    await configure({ signupMode: 'public' });
    await endUser(app, o, 'known@example.com');
    await endUser(app, o, 'banned@example.com');
    await prisma.endUser.updateMany({ where: { email: 'banned@example.com' }, data: { bannedAt: new Date() } });
    await configure({ signupMode: 'invite_only', signupEnabled: false });
    const bodies = [];
    for (const email of ['known@example.com', 'unknown@example.com', 'banned@example.com']) {
      const res = await post('start', { email });
      expect(res.statusCode).toBe(200);
      bodies.push(res.body);
    }
    expect(new Set(bodies).size).toBe(1);
    await settle();
    expect(mailed.map((m) => m.to)).toEqual(['known@example.com']);

    const refusals = [];
    for (const email of ['known@example.com', 'unknown@example.com']) {
      const { requestId: _id, ...error } = (await verify(wrongFor(mailed[0]!.code), email)).json().error;
      refusals.push(error);
    }
    expect(refusals[0]).toEqual(refusals[1]);
  });

  it('never returns the code, and tells a secret key when nothing was sent', async () => {
    vi.spyOn(emailService, 'dispatch').mockResolvedValue({ kind: 'no_transport' } as never);
    const res = await post('start', { email: EMAIL }, o.key);
    expect(res.json().data).toEqual({ emailSent: false, expiresInSeconds: 600 });
    expect((await post('start', { email: EMAIL })).json().data).toEqual({ emailSent: true, expiresInSeconds: 600 });
  });

  it('retries while mail is down do not use up the address allowance', async () => {
    vi.spyOn(emailService, 'dispatch').mockResolvedValue({ kind: 'error', message: 'smtp down' } as never);
    const { startEmailCodeSignIn } = await import('../src/modules/auth/email-code-sign-in.js');
    const application = await prisma.application.findUniqueOrThrow({ where: { id: o.applicationId } });
    const before = process.env.REKEY_TEST_ENFORCE_RATE_LIMITS;
    process.env.REKEY_TEST_ENFORCE_RATE_LIMITS = '1';
    try {
      for (let i = 0; i < 12; i += 1) {
        expect(await startEmailCodeSignIn({ application, email: 'outage@example.com', authKind: 'secret' })).toMatchObject({ emailSent: false });
      }
    } finally {
      if (before === undefined) delete process.env.REKEY_TEST_ENFORCE_RATE_LIMITS;
      else process.env.REKEY_TEST_ENFORCE_RATE_LIMITS = before;
    }
  });

  it('a secret_only product sends a browser no code for a new address, but signs existing customers in', async () => {
    await endUser(app, o, EMAIL);
    await configure({ signupMode: 'secret_only' });
    await post('start', { email: 'new@example.com' });
    await settle();
    expect(mailed).toHaveLength(0);
    expect((await verify(await start())).statusCode).toBe(200);
  });

  it('is off while the magic-link method is off', async () => {
    await configure({ methods: ['password'] });
    for (const res of [await post('start', { email: EMAIL }), await verify('123456')]) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('AUTH_METHOD_DISABLED');
    }
  });

  it('keeps the code when the client forgot a required device', async () => {
    await configure({ deviceBinding: 'required' });
    const code = await start();
    expect((await verify(code)).json().error.code).toBe('DEVICE_FINGERPRINT_REQUIRED');
    const res = await post('verify', { email: EMAIL, code, device: { fingerprint: 'fp-12345678' } });
    expect(res.statusCode, res.body).toBe(200);
  });
});
