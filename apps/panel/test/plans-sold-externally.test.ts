/**
 * An Application that sells through an external billing system has live plans
 * Rekey cannot check out. That is its configuration, not a fault, so the Plans
 * page must not raise the red "cannot be bought" banner for it.
 */

import { describe, expect, it, vi } from 'vitest';
import type { PlanRow } from '@/lib/api';

vi.mock('@/lib/api', () => ({}));

const { soldExternally, unbuyablePlans } = await import('@/app/(authed)/applications/[id]/billing/shared');

const plan = (slug: string, codes: string[]): PlanRow =>
  ({
    id: slug,
    slug,
    active: true,
    registrationStatus: 'REGISTERED',
    checkout: { ready: false, blockers: codes.map((code) => ({ provider: 'external', code, message: code })) },
  }) as unknown as PlanRow;

describe('plans sold through an external billing system', () => {
  it('counts as sold externally when the only blocker is the inbound-only provider', () => {
    const blocked = unbuyablePlans([plan('plus', ['PROVIDER_INBOUND_ONLY']), plan('duo', ['PROVIDER_INBOUND_ONLY'])]);
    expect(blocked).toHaveLength(2);
    expect(soldExternally(blocked)).toBe(true);
  });

  it('still warns when any plan has a real blocker', () => {
    const blocked = unbuyablePlans([plan('plus', ['PROVIDER_INBOUND_ONLY']), plan('duo', ['NOT_REGISTERED'])]);
    expect(soldExternally(blocked)).toBe(false);
  });
});
