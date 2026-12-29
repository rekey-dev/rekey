/**
 * The panel's "Send me a test" goes through the test-send route: to the
 * seller's own address, through the settings saved a moment ago, and when the
 * provider refuses it the answer carries the provider's own words.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config/env.js')>();
  return {
    ...actual,
    env: { ...actual.env, RESEND_DEFAULT_API_KEY: 're_pool_shared_key', RESEND_DEFAULT_FROM: 'pool@rekey.test' },
  };
});

const h = vi.hoisted(() => ({ sends: [] as Array<{ apiKey: string; to: string }>, refuse: false }));

vi.mock('resend', () => ({
  Resend: class {
    readonly emails: { send: (payload: { to: string }) => Promise<unknown> };
    constructor(apiKey: string) {
      this.emails = {
        send: async (payload) => {
          h.sends.push({ apiKey, to: payload.to });
          return h.refuse
            ? { data: null, error: { name: 'validation_error', message: 'The acme.test domain is not verified' } }
            : { data: { id: 're_msg_1' }, error: null };
        },
      };
    }
  },
}));

const { buildApp } = await import('../src/app.js');
const { operatorsConfirmTheirEmail } = await import('./confirmed-accounts.js');

operatorsConfirmTheirEmail();

describe('a test email to the seller', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;
  const email = `test-send-${Math.random().toString(36).slice(2, 8)}@example.com`;

  const call = (method: 'POST' | 'PUT', path: string, payload: Record<string, unknown>) =>
    app.inject({ method, url: `/api/v1/tenant${path}`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload });
  const testSend = (to: string) => call('POST', `/applications/${appId}/email-templates/welcome/test-send`, { to });

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  beforeEach(async () => {
    token = '';
    h.refuse = false;
    const signUp = await call('POST', '/auth/sign-up', { email, password: 'pw-one-two-three', workspaceName: 'WS' });
    token = (signUp.json().data as { accessToken: string }).accessToken;
    const created = await call('POST', '/applications/', { name: 'Acme', slug: `tm-${Math.random().toString(36).slice(2, 8)}` });
    appId = (created.json().data as { id: string }).id;
    h.sends.length = 0;
  });
  afterAll(async () => {
    await app.close();
  });

  it('on the shared sender goes to the seller and to nobody else', async () => {
    const other = await testSend('someone-else@example.com');
    expect(other.statusCode, other.body).toBe(403);
    expect(h.sends).toEqual([]);
    const own = await testSend(email);
    expect(own.json().data.kind, own.body).toBe('sent');
    expect(h.sends).toEqual([{ apiKey: 're_pool_shared_key', to: email }]);
  });

  it('uses the settings just saved, and reports what the provider refused it for', async () => {
    const saved = await call('PUT', `/applications/${appId}/email-credentials`, {
      provider: 'resend',
      apiKey: 're_own_key',
      fromAddress: 'hello@acme.test',
      fromName: 'Acme',
    });
    expect(saved.statusCode, saved.body).toBe(200);
    h.sends.length = 0;
    h.refuse = true;
    const res = await testSend(email);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toMatchObject({ kind: 'error', message: expect.stringContaining('domain is not verified') });
    expect(h.sends[0]).toEqual({ apiKey: 're_own_key', to: email });
  });
});
