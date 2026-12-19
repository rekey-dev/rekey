/**
 * Dodo Payments webhooks are signed by the Standard Webhooks scheme: the
 * signature covers the webhook id, the timestamp and the raw body, the
 * timestamp bounds replay, and the id is the idempotency key. Nothing here
 * calls Dodo.
 */

import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { billingCredentialsService } from '../src/modules/billing/credentials.service.js';
import { standardWebhookSignature, verifyStandardWebhook } from '../src/modules/billing/providers/standard-webhooks.js';

const ADMIN_KEY = process.env.SUPER_ADMIN_KEY!;
const newSecret = (): string => `whsec_${randomBytes(24).toString('base64')}`;
const now = (): number => Math.floor(Date.now() / 1000);

interface TestApp {
  id: string;
  slug: string;
  secret: string;
}

describe('Dodo Payments webhook signature', () => {
  let app: FastifyInstance;
  let shop: TestApp;
  let other: TestApp;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  async function createApp(slug: string): Promise<TestApp> {
    const tenant = await app
      .inject({
        method: 'POST',
        url: '/api/v1/admin/tenants',
        headers: { authorization: `Bearer ${ADMIN_KEY}` },
        payload: { name: `T ${slug}`, ownerEmail: `${slug}@example.com` },
      })
      .then((r) => r.json().data as { id: string });
    const created = await app
      .inject({
        method: 'POST',
        url: '/api/v1/admin/applications',
        headers: { authorization: `Bearer ${ADMIN_KEY}` },
        payload: { tenantId: tenant.id, name: slug, slug, enableBilling: true },
      })
      .then((r) => r.json().data as { id: string });
    const secret = newSecret();
    await billingCredentialsService.upsertCredentials(created.id, 'dodo', { apiKey: 'dodo_key_ci', webhookSecret: secret }, { enabled: true, mode: 'test' });
    return { id: created.id, slug, secret };
  }

  beforeEach(async () => {
    shop = await createApp('dodo-sig-shop');
    other = await createApp('dodo-sig-other');
  });

  const ping = { business_id: 'bus_1', type: 'payment.processing', timestamp: '2026-12-17T00:00:00Z', data: { payload_type: 'Payment', payment_id: 'pay_x' } };

  function deliver(
    target: TestApp,
    opts: { raw?: string; id?: string; timestamp?: number; signature?: string | null; secret?: string } = {},
  ) {
    const raw = opts.raw ?? JSON.stringify(ping);
    const id = opts.id ?? `msg_${randomBytes(6).toString('hex')}`;
    const timestamp = opts.timestamp ?? now();
    const signature = opts.signature === undefined ? standardWebhookSignature(opts.secret ?? target.secret, id, timestamp, raw) : opts.signature;
    return app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/billing/dodo/${target.slug}`,
      headers: {
        'content-type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': String(timestamp),
        ...(signature !== null && { 'webhook-signature': signature }),
      },
      payload: raw,
    });
  }

  it('accepts a delivery signed with the endpoint secret', async () => {
    const res = await deliver(shop);
    expect(res.statusCode, res.body).toBe(200);
  });

  it('refuses a delivery with no signature header', async () => {
    const res = await deliver(shop, { signature: null });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('WEBHOOK_SIGNATURE_MISSING');
  });

  it('refuses a body changed after signing', async () => {
    const raw = JSON.stringify(ping);
    const id = 'msg_tampered';
    const timestamp = now();
    const res = await deliver(shop, {
      raw: raw.replace('pay_x', 'pay_y'),
      id,
      timestamp,
      signature: standardWebhookSignature(shop.secret, id, timestamp, raw),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
  });

  it('refuses a signature moved onto another webhook id, since the id is signed', async () => {
    const raw = JSON.stringify(ping);
    const timestamp = now();
    const res = await deliver(shop, { id: 'msg_new', timestamp, signature: standardWebhookSignature(shop.secret, 'msg_old', timestamp, raw) });
    expect(res.json().error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
  });

  it("refuses a signature made with another Application's secret", async () => {
    const res = await deliver(shop, { secret: other.secret });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
  });

  it('refuses a correctly signed delivery whose timestamp is more than five minutes old or ahead', async () => {
    for (const timestamp of [now() - 301, now() + 301]) {
      const res = await deliver(shop, { timestamp });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('WEBHOOK_SIGNATURE_STALE');
    }
    expect(await prisma.webhookEvent.count({ where: { applicationId: shop.id } })).toBe(0);
  });

  it('applies a replayed webhook id once', async () => {
    const first = await deliver(shop, { id: 'msg_replayed' });
    expect(first.json()).toMatchObject({ received: true, processed: true });
    const again = await deliver(shop, { id: 'msg_replayed' });
    expect(again.json()).toMatchObject({ received: true, processed: false, reason: 'duplicate' });
    expect(await prisma.webhookEvent.findMany({ where: { applicationId: shop.id, provider: 'dodo' } })).toEqual([
      expect.objectContaining({ providerEventId: 'msg_replayed' }),
    ]);
  });

  it('accepts any one of several signatures, which is how a rotating sender signs', async () => {
    const raw = JSON.stringify(ping);
    const id = 'msg_rotating';
    const timestamp = now();
    const signature = `${standardWebhookSignature(newSecret(), id, timestamp, raw)} ${standardWebhookSignature(shop.secret, id, timestamp, raw)}`;
    const res = await deliver(shop, { raw, id, timestamp, signature });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('accepts the previous secret while it is kept for a rotation, and not after it is cleared', async () => {
    const previous = shop.secret;
    const current = newSecret();
    await billingCredentialsService.upsertCredentials(shop.id, 'dodo', { webhookSecret: current, previousWebhookSecret: previous }, {});
    expect((await deliver(shop, { secret: previous })).statusCode).toBe(200);
    expect((await deliver(shop, { secret: current })).statusCode).toBe(200);

    await billingCredentialsService.upsertCredentials(shop.id, 'dodo', { previousWebhookSecret: '' }, {});
    const res = await deliver(shop, { secret: previous });
    expect(res.json().error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
  });

  describe('previous secret expiry', () => {
    const HOUR = 60 * 60 * 1000;
    afterEach(() => {
      vi.useRealTimers();
    });
    const at = (offsetMs: number): void => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + offsetMs });
    };

    it('stops accepting the previous secret 24 hours after it was saved', async () => {
      const previous = shop.secret;
      await billingCredentialsService.upsertCredentials(shop.id, 'dodo', { webhookSecret: newSecret(), previousWebhookSecret: previous }, {});
      at(23 * HOUR);
      expect((await deliver(shop, { secret: previous })).statusCode).toBe(200);
      vi.useRealTimers();
      at(25 * HOUR);
      const res = await deliver(shop, { secret: previous });
      expect(res.json().error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    });

    it('ignores an expiry sent by the client', async () => {
      const previous = shop.secret;
      const farFuture = new Date(Date.now() + 365 * 24 * HOUR).toISOString();
      await billingCredentialsService.upsertCredentials(
        shop.id,
        'dodo',
        { webhookSecret: newSecret(), previousWebhookSecret: previous, previousWebhookSecretExpiresAt: farFuture },
        {},
      );
      const stored = await billingCredentialsService.loadDecrypted(shop.id, 'dodo');
      expect(Date.parse(stored!.previousWebhookSecretExpiresAt!)).toBeLessThanOrEqual(Date.now() + 24 * HOUR);
      at(25 * HOUR);
      expect((await deliver(shop, { secret: previous })).json().error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    });

    it('does not restart the 24 hours when another field is edited', async () => {
      const previous = shop.secret;
      await billingCredentialsService.upsertCredentials(shop.id, 'dodo', { webhookSecret: newSecret(), previousWebhookSecret: previous }, {});
      at(20 * HOUR);
      await billingCredentialsService.upsertCredentials(shop.id, 'dodo', { apiKey: 'dodo_key_edited' }, {});
      vi.useRealTimers();
      at(25 * HOUR);
      expect((await deliver(shop, { secret: previous })).json().error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    });

    it('refuses a previous secret stored without an expiry', async () => {
      const previous = shop.secret;
      await billingCredentialsService.upsertRaw(shop.id, 'dodo', { apiKey: 'dodo_key_ci', webhookSecret: newSecret(), previousWebhookSecret: previous }, {});
      expect((await deliver(shop, { secret: previous })).json().error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    });
  });

  it('compares the whole signature, not a prefix of it', () => {
    const raw = '{}';
    const timestamp = now();
    const genuine = standardWebhookSignature(shop.secret, 'msg_p', timestamp, raw);
    const headers = { 'webhook-id': 'msg_p', 'webhook-timestamp': String(timestamp), 'webhook-signature': genuine.slice(0, -4) };
    expect(verifyStandardWebhook({ rawBody: raw, headers }, shop.secret, 'Dodo Payments').ok).toBe(false);
  });

  it('refuses to verify with a secret too short to keep anyone else from signing', () => {
    const weak = 'whsec_';
    const raw = '{}';
    const timestamp = now();
    const headers = { 'webhook-id': 'msg_w', 'webhook-timestamp': String(timestamp), 'webhook-signature': standardWebhookSignature(weak, 'msg_w', timestamp, raw) };
    expect(verifyStandardWebhook({ rawBody: raw, headers }, weak, 'Dodo Payments')).toMatchObject({ ok: false, code: 'WEBHOOK_SIGNATURE_INVALID' });
  });

  it('refuses to save a signing secret that is not a whole whsec_ key', async () => {
    for (const webhookSecret of ['whsec_', 'whsec_not base64 at all', `whsec_${randomBytes(8).toString('base64')}`]) {
      await expect(billingCredentialsService.upsertCredentials(shop.id, 'dodo', { webhookSecret }, {})).rejects.toThrow(/whsec_/);
    }
  });
});
