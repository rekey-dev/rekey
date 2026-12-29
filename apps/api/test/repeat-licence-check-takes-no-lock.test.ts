/**
 * A computer that already holds its place on a licence is checked without
 * the seat lock; one that gave its place back goes through the lock again.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { licensesService } from '../src/modules/licenses/licenses.service.js';
import { countQueries } from './query-counter.js';

describe('repeat licence check', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  async function oneSeatLicence(): Promise<{ applicationId: string; rawKey: string }> {
    const slug = Math.random().toString(36).slice(2, 8);
    const call = async (url: string, payload: Record<string, unknown>, token?: string) => {
      const r = await app.inject({ method: 'POST', url, payload, ...(token && { headers: { authorization: `Bearer ${token}` } }) });
      if (r.statusCode >= 300) throw new Error(`${url} ${r.statusCode}: ${r.body}`);
      return r.json().data as Record<string, string>;
    };
    const op = await call('/api/v1/tenant/auth/sign-up', { email: `rl-${slug}@example.com`, password: 'pw-one-two-three', workspaceName: `WS ${slug}` });
    const token = op.accessToken!;
    const application = await call('/api/v1/tenant/applications/', { name: 'Rl', slug: `rl-${slug}`, enableBilling: true }, token);
    const base = `/api/v1/tenant/applications/${application.id}`;
    const user = await call(`${base}/end-users`, { email: 'holder@example.com', password: 'pw-one-two-three' }, token);
    const licence = await call(`${base}/licenses`, { endUserId: user.id, kind: 'SEATS', seatsAllowed: 1 }, token);
    return { applicationId: application.id!, rawKey: licence.rawKey! };
  }

  it('confirms a held seat without locking the licence', async () => {
    const l = await oneSeatLicence();
    const check = () => licensesService.verify({ ...l, machineFingerprint: 'machine-a' });
    const first = await countQueries(check);
    expect(first.queries.some((q) => /FOR UPDATE/.test(q))).toBe(true);

    const repeat = await countQueries(check);
    expect(repeat.queries.some((q) => /FOR UPDATE/.test(q))).toBe(false);
    expect(repeat.queries.length).toBeLessThan(first.queries.length);
    expect((await check()).ok).toBe(true);
  });

  it('sends a computer that gave its seat back through the seat count again', async () => {
    const l = await oneSeatLicence();
    expect((await licensesService.verify({ ...l, machineFingerprint: 'machine-a' })).ok).toBe(true);
    expect((await licensesService.deactivate({ ...l, machineFingerprint: 'machine-a' })).ok).toBe(true);
    expect((await licensesService.verify({ ...l, machineFingerprint: 'machine-b' })).ok).toBe(true);

    const back = await licensesService.verify({ ...l, machineFingerprint: 'machine-a' });
    expect(back).toMatchObject({ ok: false, reason: 'seats_exhausted' });
    expect((await licensesService.verify({ ...l, machineFingerprint: 'machine-b' })).ok).toBe(true);
  });
});
