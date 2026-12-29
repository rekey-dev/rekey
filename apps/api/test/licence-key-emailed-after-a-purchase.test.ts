/**
 * A buyer whose purchase gives them a licence is mailed the key once, and a
 * key an operator hands out by hand is not mailed.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { entitlementsService } from '../src/modules/billing/entitlements.service.js';
import { emailService } from '../src/modules/email/email.service.js';
import { EMAIL_EVENTS } from '../src/modules/email/events.js';

describe('the licence key email', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;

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

  beforeEach(async () => {
    const slug = Math.random().toString(36).slice(2, 8);
    const su = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/auth/sign-up',
      payload: { email: `key-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
    });
    token = (su.json().data as { accessToken: string }).accessToken;
    const ac = await app.inject({
      method: 'POST',
      url: '/api/v1/tenant/applications/',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Pixelforge', slug: `key-${slug}` },
    });
    appId = (ac.json().data as { id: string }).id;
  });

  const auth = (): { authorization: string } => ({ authorization: `Bearer ${token}` });

  async function post(path: string, payload: Record<string, unknown>): Promise<{ id: string }> {
    const r = await app.inject({ method: 'POST', url: `/api/v1/tenant/applications/${appId}${path}`, headers: auth(), payload });
    if (r.statusCode !== 201) throw new Error(`${path} ${r.statusCode}: ${r.body}`);
    return r.json().data as { id: string };
  }

  function licenceMails(dispatch: { mock: { calls: unknown[][] } }): Array<{ to: string; variables: Record<string, string> }> {
    return dispatch.mock.calls
      .map((c) => c[0] as { eventKey: string; to: string; variables: Record<string, string> })
      .filter((m) => m.eventKey === 'license_ready');
  }

  it('mails the whole key to the buyer once, however often the purchase is provisioned', async () => {
    const plan = await post('/plans', { slug: 'pro', name: 'Pixelforge Pro', kind: 'LICENSE', licenseKind: 'PERPETUAL' });
    const buyer = await post('/end-users', { email: 'buyer@example.com', password: 'pw-one-two-three' });
    const sub = await prisma.subscription.create({
      data: { applicationId: appId, endUserId: buyer.id, planId: plan.id, status: 'ACTIVE', provider: 'stripe' },
    });
    const dispatch = vi.spyOn(emailService, 'dispatch').mockResolvedValue({ kind: 'sent' } as never);

    await entitlementsService.provision({ subscription: sub });
    await entitlementsService.provision({ subscription: sub });
    await vi.waitFor(() => expect(licenceMails(dispatch)).toHaveLength(1));

    const [mail] = licenceMails(dispatch);
    expect(mail!.to).toBe('buyer@example.com');
    expect(mail!.variables.planName).toBe('Pixelforge Pro');
    const licence = await prisma.license.findFirstOrThrow({ where: { applicationId: appId, endUserId: buyer.id } });
    const sentKey = mail!.variables.licenseKey ?? '';
    expect(sentKey.startsWith(licence.keyPrefix)).toBe(true);
    expect(sentKey.length).toBeGreaterThan(licence.keyPrefix.length);
  });

  it('does not mail a key the operator issues by hand, who is shown it instead', async () => {
    const buyer = await post('/end-users', { email: 'handed@example.com', password: 'pw-one-two-three' });
    const dispatch = vi.spyOn(emailService, 'dispatch').mockResolvedValue({ kind: 'sent' } as never);
    await post('/licenses', { endUserId: buyer.id, kind: 'PERPETUAL' });
    await new Promise((r) => setTimeout(r, 50));
    expect(licenceMails(dispatch)).toHaveLength(0);
  });

  it('has default copy that shows the key and the plan', async () => {
    const rendered = await emailService.previewWithSamples(appId, 'license_ready');
    expect(rendered.subject).toBe('Your Pixelforge licence key');
    expect(rendered.html).toContain(EMAIL_EVENTS.license_ready.sampleValues.licenseKey);
  });
});
