/**
 * "Free this seat" on a customer's Devices tab frees only a seat that customer
 * holds. The ids arrive from the browser, so the action finds the seat among
 * the customer's own seats and takes its licence from there.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Call {
  method: string;
  path: string;
}

const calls: Call[] = [];
const held = [{ id: 'act_studio', licenseId: 'lic_noah' }];

vi.mock('@/lib/api', () => ({
  PanelApiError: class extends Error {},
  errorQuery: async () => 'error=X',
  api: async (call: Call) => {
    calls.push(call);
    return call.method === 'GET' ? { items: held, page: { total: held.length } } : {};
  },
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));

const { freeCustomerSeat } = await import('@/app/(authed)/applications/[id]/licenses/seat-actions');

async function redirectOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    const match = /^REDIRECT (.*)$/.exec((err as Error).message);
    if (match) return match[1]!;
    throw err;
  }
  throw new Error('no redirect');
}

beforeEach(() => {
  calls.length = 0;
});

describe('freeing a seat from the customer page', () => {
  it("releases the customer's seat on the licence it is held on", async () => {
    const to = await redirectOf(() => freeCustomerSeat('app_1', 'eu_noah', 'act_studio'));
    expect(to).toBe('/applications/app_1/end-users/eu_noah/devices?seat=freed');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v1/tenant/applications/app_1/end-users/eu_noah/license-activations?limit=100',
      'POST /api/v1/tenant/applications/app_1/licenses/lic_noah/activations/act_studio/release',
    ]);
  });

  it("frees nothing for a seat that is not this customer's, or is already free", async () => {
    const to = await redirectOf(() => freeCustomerSeat('app_1', 'eu_noah', 'act_someone_else'));
    expect(to).toBe('/applications/app_1/end-users/eu_noah/devices?seat=gone');
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });
});
