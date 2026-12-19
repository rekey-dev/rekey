/**
 * Devices held beyond a limit that came down.
 *
 * `max_devices` only refuses a NEW device, so an end-user who registered
 * three and then dropped to a plan that allows one still holds three.
 * `authConfig.deviceOverLimit` decides what happens to the other two: nothing
 * by default, or a release of the oldest or the newest by first use, on the
 * next sign-in or refresh from any of the end-user's devices.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { devicesService } from '../src/modules/devices/devices.service.js';
import { makeEndUser, setDefaultDeviceLimit, waitForDeliveries } from './device-fixtures.js';
import { operatorsConfirmTheirEmail } from './confirmed-accounts.js';

operatorsConfirmTheirEmail();

describe('devices over a lowered limit', () => {
  let app: FastifyInstance;
  let token: string;
  let appId: string;
  let userId: string;

  const auth = (): { authorization: string } => ({ authorization: `Bearer ${token}` });
  const touch = (label: string) =>
    devicesService.touch({ applicationId: appId, endUserId: userId, fingerprint: `fp-${label}-0000`, label });

  async function statuses(): Promise<Record<string, string>> {
    const rows = await prisma.device.findMany({ where: { endUserId: userId } });
    return Object.fromEntries(rows.map((d) => [d.label, d.status]));
  }

  async function setOverLimit(deviceOverLimit: string): Promise<void> {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenant/applications/${appId}/auth-config`,
      headers: auth(),
      payload: { deviceOverLimit },
    });
    expect(res.statusCode).toBe(200);
  }

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  /** Three devices first used an hour apart, then a limit of one. */
  beforeEach(async () => {
    const slug = Math.random().toString(36).slice(2, 8);
    token = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/auth/sign-up',
        payload: { email: `ol-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` },
      })
      .then((r) => (r.json().data as { accessToken: string }).accessToken);
    appId = await app
      .inject({
        method: 'POST',
        url: '/api/v1/tenant/applications/',
        headers: auth(),
        payload: { name: 'OL', slug: `ol-${slug}`, enableBilling: true },
      })
      .then((r) => (r.json().data as { id: string }).id);
    userId = await makeEndUser(app, token, appId, 'holder@example.com');

    await setDefaultDeviceLimit(app, token, appId, 3);
    for (const [i, label] of ['first', 'second', 'third'].entries()) {
      expect((await touch(label)).kind).toBe('ok');
      await prisma.device.updateMany({
        where: { endUserId: userId, label },
        data: { firstSeenAt: new Date(Date.now() - (3 - i) * 3_600_000) },
      });
    }
    await setDefaultDeviceLimit(app, token, appId, 1);
  });

  it('keeps every device signed in unless the application says otherwise', async () => {
    expect((await touch('first')).kind).toBe('ok');

    expect(await statuses()).toEqual({ first: 'ACTIVE', second: 'ACTIVE', third: 'ACTIVE' });
  });

  it('releases the oldest, whichever device asks, and ends their sessions', async () => {
    await setOverLimit('release_oldest');
    const endpoint = await prisma.webhookEndpoint.create({
      data: { applicationId: appId, url: 'https://hooks.example/devices', secret: 'whsec_test', events: ['device.released'] },
    });

    // The oldest device asking does not save it.
    const asked = await touch('first');

    expect(asked.kind).toBe('limit_reached');
    expect(await statuses()).toEqual({ first: 'RELEASED', second: 'RELEASED', third: 'ACTIVE' });
    const deliveries = await waitForDeliveries({ applicationId: appId, endpointId: endpoint.id }, 2);
    expect(deliveries.map((d) => (d.payload as { data: { releasedBy: string } }).data.releasedBy)).toEqual([
      'system',
      'system',
    ]);
    // Settled: the device that stayed is not released by a later touch.
    expect((await touch('third')).kind).toBe('ok');
    expect((await statuses()).third).toBe('ACTIVE');
  });

  it('never goes below the limit when several devices ask at once', async () => {
    await setOverLimit('release_oldest');

    await Promise.all([touch('first'), touch('second'), touch('third'), touch('third'), touch('second')]);

    expect(await statuses()).toEqual({ first: 'RELEASED', second: 'RELEASED', third: 'ACTIVE' });
  });

  it('releases the newest when that is the setting', async () => {
    await setOverLimit('release_newest');

    expect((await touch('first')).kind).toBe('ok');

    expect(await statuses()).toEqual({ first: 'ACTIVE', second: 'RELEASED', third: 'RELEASED' });
  });
});
