/**
 * Trading an identity provider's own access token for a session.
 *
 * The provider's UserInfo endpoint vouches for every token it ever minted, so
 * what is asserted here is everything that stops "some valid token" from being
 * enough: the route is off until an operator names who tokens are issued to,
 * the answer has to name one of them, a token is spent once, and an identity
 * the provider will not vouch an address for neither links nor creates.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { __resetForTests } from '../src/modules/oauth/providers/oidc.js';
import { operatorsConfirmTheirEmail, endUsersConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();
endUsersConfirmTheirEmail();

const ISSUER = 'https://issuer.test';
const AUDIENCE = 'first-party-app';

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The issuer: discovery, and a UserInfo that answers per bearer token. */
function stubIssuer(userinfoByToken: Record<string, Record<string, unknown>>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/.well-known/openid-configuration')) {
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        userinfo_endpoint: `${ISSUER}/userinfo`,
      });
    }
    if (url.endsWith('/userinfo')) {
      const bearer = String(new Headers(init?.headers).get('authorization')).replace(/^Bearer /, '');
      const claims = userinfoByToken[bearer];
      return claims ? json(claims) : json({ error: 'invalid_token' }, 401);
    }
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('OAuth access token exchange', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetForTests();
  });

  async function bootstrap(
    slug: string,
    audiences?: string[],
    trustIssuerEmails?: boolean,
  ): Promise<{ applicationId: string; key: string }> {
    const tenant = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `op-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
      })
      .then((r) => r.json().data as { accessToken: string });
    const auth = { authorization: `Bearer ${tenant.accessToken}` };
    const application = await app
      .inject({ method: 'POST', url: '/api/v1/tenant/applications/', headers: auth, payload: { name: `App ${slug}`, slug } })
      .then((r) => r.json().data as { id: string });
    const key = await app
      .inject({
        method: 'POST',
        url: `/api/v1/tenant/applications/${application.id}/api-keys`,
        headers: auth,
        payload: { name: 'k', mode: 'live' },
      })
      .then((r) => r.json().data as { rawKey: string });
    const configured = await app.inject({
      method: 'PUT',
      url: `/api/v1/tenant/applications/${application.id}/oauth-config/oidc`,
      headers: auth,
      payload: {
        clientId: 'rekey-client',
        clientSecret: 'shh',
        redirectUri: 'https://app.example/callback',
        issuerUrl: ISSUER,
        ...(audiences && { tokenExchangeAudiences: audiences }),
        ...(trustIssuerEmails !== undefined && { trustIssuerEmails }),
      },
    });
    expect(configured.statusCode).toBe(200);
    return { applicationId: application.id, key: key.rawKey };
  }

  const exchange = (key: string, accessToken: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/oauth/oidc/token-exchange',
      headers: { authorization: `Bearer ${key}` },
      payload: { accessToken },
    });

  const code = (res: { json: () => { error?: { code?: string } } }): string | undefined => res.json().error?.code;

  it('is off until the operator names an audience, and asks the issuer nothing', async () => {
    const { key } = await bootstrap('tx-off');
    const fetchMock = stubIssuer({ tok: { sub: 'u1', azp: AUDIENCE, email: 'a@example.com', email_verified: true } });

    const res = await exchange(key, 'tok');

    expect(res.statusCode).toBe(403);
    expect(code(res)).toBe('OAUTH_TOKEN_EXCHANGE_DISABLED');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('signs the subject in, lands a later token on the same end-user, and spends each token once', async () => {
    const { key, applicationId } = await bootstrap('tx-ok', [AUDIENCE]);
    const claims = { sub: 'usr_1', azp: AUDIENCE, email: 'Buyer@Example.com', email_verified: true };
    stubIssuer({ 'tok-1': claims, 'tok-2': claims });

    const first = await exchange(key, 'tok-1');
    expect(first.statusCode).toBe(200);
    const firstUser = (first.json().data as { endUser: { id: string; email: string } }).endUser;
    expect(firstUser.email).toBe('buyer@example.com');

    const replay = await exchange(key, 'tok-1');
    expect(replay.statusCode).toBe(401);
    expect(code(replay)).toBe('OAUTH_ACCESS_TOKEN_REUSED');

    const second = await exchange(key, 'tok-2');
    expect((second.json().data as { endUser: { id: string } }).endUser.id).toBe(firstUser.id);

    // The same row a code sign-in through `oidc` would find.
    const identity = await prisma.oAuthIdentity.findFirstOrThrow({ where: { applicationId, provider: 'oidc' } });
    expect(identity.providerAccountId).toBe('usr_1');
  });

  it('refuses a token the issuer accepts but issued to someone else, or to nobody named', async () => {
    const { key } = await bootstrap('tx-aud', [AUDIENCE]);
    stubIssuer({
      other: { sub: 'usr_2', azp: 'some-other-client', email: 'b@example.com', email_verified: true },
      unbound: { sub: 'usr_2', email: 'b@example.com', email_verified: true },
      // Issued to another client, for an API every client shares.
      shared: { sub: 'usr_2', azp: 'some-other-client', aud: AUDIENCE, email: 'b@example.com', email_verified: true },
    });

    for (const token of ['other', 'unbound', 'shared']) {
      const res = await exchange(key, token);
      expect(res.statusCode).toBe(401);
      expect(code(res)).toBe('OAUTH_ACCESS_TOKEN_AUDIENCE');
    }
  });

  it('refuses a token the issuer rejects', async () => {
    const { key } = await bootstrap('tx-rejected', [AUDIENCE]);
    stubIssuer({});

    const res = await exchange(key, 'revoked');

    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe('OAUTH_ACCESS_TOKEN_REJECTED');
  });

  it('answers a retryable 502 when the issuer cannot be reached', async () => {
    const { key } = await bootstrap('tx-down', [AUDIENCE]);
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('connect ECONNREFUSED'))));

    const res = await exchange(key, 'any');

    expect(res.statusCode).toBe(502);
    expect(code(res)).toBe('OAUTH_USERINFO_FAILED');
  });

  it('creates nothing from an address the issuer does not vouch for, however it is spelled', async () => {
    const { key, applicationId } = await bootstrap('tx-unverified', [AUDIENCE]);
    stubIssuer({
      unverified: { sub: 'usr_3', azp: AUDIENCE, email: 'c@example.com', email_verified: false },
      // A user-editable name shaped like an address is not an address.
      username: { sub: 'usr_4', azp: AUDIENCE, preferred_username: 'victim@example.com', email_verified: true },
    });

    for (const token of ['unverified', 'username']) {
      const res = await exchange(key, token);
      expect(res.statusCode).toBe(401);
      expect(code(res)).toBe('OAUTH_EMAIL_NOT_VERIFIED');
    }
    expect(await prisma.endUser.count({ where: { applicationId } })).toBe(0);
  });

  it('takes every address from an issuer the operator trusts, until the issuer URL changes', async () => {
    const { key, applicationId } = await bootstrap('tx-trusted', [AUDIENCE], true);
    stubIssuer({
      // The issuer never says `email_verified` at all.
      first: { sub: 'usr_t1', azp: AUDIENCE, email: 'trusted@example.com' },
      // Trust covers an address, not its absence.
      none: { sub: 'usr_t3', azp: AUDIENCE },
      // Trust covers silence, not the issuer saying no.
      denied: { sub: 'usr_t4', azp: AUDIENCE, email: 'denied@example.com', email_verified: false },
      // Some issuers answer in strings; that is still the issuer saying no.
      stringly: { sub: 'usr_t5', azp: AUDIENCE, email: 'stringly@example.com', email_verified: 'false' },
    });

    const res = await exchange(key, 'first');
    expect(res.statusCode).toBe(200);
    const user = await prisma.endUser.findFirstOrThrow({ where: { applicationId, email: 'trusted@example.com' } });
    expect(user.emailVerified).toBe(true);
    expect(code(await exchange(key, 'none'))).toBe('OAUTH_EMAIL_NOT_VERIFIED');
    expect(code(await exchange(key, 'denied'))).toBe('OAUTH_EMAIL_NOT_VERIFIED');
    expect(code(await exchange(key, 'stringly'))).toBe('OAUTH_EMAIL_NOT_VERIFIED');

    // Trust was given to one issuer; pointing the provider elsewhere drops it,
    // even from a form that still sends the box ticked.
    const { oauthService } = await import('../src/modules/oauth/oauth.service.js');
    await oauthService.setProviderConfig({
      applicationId,
      providerName: 'oidc',
      public: { clientId: 'rekey-client', redirectUri: 'https://app.example/callback', issuerUrl: 'https://other.test' },
      trustIssuerEmails: true,
      clientSecret: 'shh',
    });
    const stored = (await prisma.application.findUniqueOrThrow({ where: { id: applicationId } })).oauthConfig as Record<
      string,
      { trustIssuerEmails?: boolean }
    >;
    expect(stored.oidc?.trustIssuerEmails).toBeUndefined();
  });

  it('does not hand an account to a second subject that now carries its address', async () => {
    const { key } = await bootstrap('tx-reuse', [AUDIENCE]);
    stubIssuer({
      owner: { sub: 'usr_5', azp: AUDIENCE, email: 'd@example.com', email_verified: true },
      // A different account at the issuer that holds the same address later.
      newcomer: { sub: 'usr_6', azp: AUDIENCE, email: 'd@example.com', email_verified: true },
    });
    expect((await exchange(key, 'owner')).statusCode).toBe(200);

    const res = await exchange(key, 'newcomer');

    expect(res.statusCode).toBe(401);
    expect(code(res)).toBe('OAUTH_EMAIL_HELD_BY_ANOTHER_IDENTITY');
  });

  it('still hands an unconfirmed account to the subject that proves its address', async () => {
    const { key, applicationId } = await bootstrap('tx-squat', [AUDIENCE]);
    // Someone registered the address first without proving it, through the
    // same provider.
    const squatter = await prisma.endUser.create({
      data: { applicationId, email: 'owner@example.com', emailVerified: false },
    });
    await prisma.oAuthIdentity.create({
      data: { applicationId, endUserId: squatter.id, provider: 'oidc', providerAccountId: 'usr_squatter', email: 'owner@example.com' },
    });
    stubIssuer({ real: { sub: 'usr_owner', azp: AUDIENCE, email: 'owner@example.com', email_verified: true } });

    const res = await exchange(key, 'real');

    expect(res.statusCode).toBe(200);
    const identities = await prisma.oAuthIdentity.findMany({ where: { endUserId: squatter.id } });
    expect(identities.map((i) => i.providerAccountId)).toEqual(['usr_owner']);
  });

  it('does not spend a token whose sign-in was refused for something the app can correct', async () => {
    const { key, applicationId } = await bootstrap('tx-retry', [AUDIENCE]);
    await prisma.application.update({
      where: { id: applicationId },
      data: {
        authConfig: {
          ...((await prisma.application.findUniqueOrThrow({ where: { id: applicationId } })).authConfig as object),
          deviceBinding: 'required',
        },
      },
    });
    stubIssuer({ tok: { sub: 'usr_9', azp: AUDIENCE, email: 'e@example.com', email_verified: true } });

    const withoutDevice = await exchange(key, 'tok');
    expect(withoutDevice.statusCode).toBeGreaterThanOrEqual(400);
    expect(code(withoutDevice)).not.toBe('OAUTH_ACCESS_TOKEN_REUSED');

    const withDevice = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/oauth/oidc/token-exchange',
      headers: { authorization: `Bearer ${key}` },
      payload: { accessToken: 'tok', device: { fingerprint: 'fingerprint-0001' } },
    });
    expect(withDevice.statusCode).toBe(200);
  });

  it('stays on when the provider config is saved again without naming the audiences', async () => {
    const { key, applicationId } = await bootstrap('tx-rotate', [AUDIENCE]);
    const tenant = await prisma.application.findUniqueOrThrow({ where: { id: applicationId } });
    // A secret rotation: the same PUT, without the list.
    const stored = tenant.oauthConfig as Record<string, { tokenExchangeAudiences?: string[] }>;
    expect(stored.oidc?.tokenExchangeAudiences).toEqual([AUDIENCE]);
    const { oauthService } = await import('../src/modules/oauth/oauth.service.js');
    await oauthService.setProviderConfig({
      applicationId,
      providerName: 'oidc',
      public: { clientId: 'rekey-client', redirectUri: 'https://app.example/callback', issuerUrl: ISSUER },
      clientSecret: 'rotated',
    });
    stubIssuer({ 'tok-rotated': { sub: 'usr_10', azp: AUDIENCE, email: 'f@example.com', email_verified: true } });

    expect((await exchange(key, 'tok-rotated')).statusCode).toBe(200);
  });
});
