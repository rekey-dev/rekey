/**
 * An operator turns passkey sign-in on by naming the domain and the pages
 * that use it; a page off that domain is refused, and null turns it off.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';

describe('passkey settings', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;
  let publishableKey: string;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  beforeEach(async () => {
    const slug = Math.random().toString(36).slice(2, 8);
    const su = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `pk-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    });
    token = (su.json().data as { accessToken: string }).accessToken;
    const ac = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Pk', slug: `pk-${slug}` },
    });
    const made = ac.json().data as { id: string; publicKey: string };
    appId = made.id;
    publishableKey = made.publicKey;
  });
  afterAll(async () => {
    await app.close();
  });

  const save = (webauthn: unknown) =>
    app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${appId}/auth-config`,
      headers: { authorization: `Bearer ${token}` },
      payload: { webauthn },
    });
  const start = () =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/passkey/authenticate/start',
      headers: { authorization: `Bearer ${publishableKey}` },
      payload: {},
    });

  it('is off until the operator names a domain', async () => {
    const res = await start();
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('WEBAUTHN_NOT_CONFIGURED');
  });

  it('refuses a page that is not on the passkey domain, or not https', async () => {
    for (const rpOrigins of [['https://evil.test'], ['http://app.example.com'], ['https://app.example.com/login']]) {
      const res = await save({ rpId: 'example.com', rpOrigins });
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(res.statusCode).toBe(400);
    }
  });

  it('starts a passkey sign-in once saved, and stops when cleared', async () => {
    const saved = await save({ rpId: 'Example.com', rpOrigins: ['https://app.example.com/', 'https://example.com'] });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().data.authConfig.webauthn).toEqual({
      rpId: 'example.com',
      rpOrigins: ['https://app.example.com', 'https://example.com'],
    });
    const on = await start();
    expect(on.statusCode).toBe(200);
    expect(on.json().data.options.rpId).toBe('example.com');

    const local = await save({ rpId: 'localhost', rpOrigins: ['http://localhost:3000'] });
    expect(local.statusCode).toBe(200);

    const cleared = await save(null);
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().data.authConfig.webauthn).toBeUndefined();
    expect((await start()).json().error.code).toBe('WEBAUTHN_NOT_CONFIGURED');
  });
});
