/**
 * "Can only be bought after" on the plan forms, and the note on a plan a
 * customer can buy without paying for a cheaper step first.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlanLadderWarning } from '@rekey.dev/shared-types';

const calls: Array<{ method: string; body?: Record<string, unknown> }> = [];

vi.mock('@/lib/api', () => ({
  PanelApiError: class extends Error {},
  errorQuery: async () => '',
  api: async (call: { method: string; body?: Record<string, unknown> }) => {
    calls.push(call);
    return {};
  },
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));

const { createPlan, editPlan } = await import('@/app/(authed)/applications/[id]/plans/plan-actions');
const { requiredPlanNotOnSaleText, skippedStepText } = await import('@/lib/plan-ladder');
const { RequiredPlanField } = await import('@/components/RequiredPlanField');

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

const settle = (run: Promise<void>) => run.catch((err: Error) => expect(err.message).toMatch(/^REDIRECT /));

beforeEach(() => {
  calls.length = 0;
});

describe('Can only be bought after', () => {
  it('sends the chosen plan on edit, and null for Any time', async () => {
    await settle(editPlan('app_1', { slug: 'pc_3', currency: 'USD', paid: true }, form({ name: 'Three', requiresPlan: 'pc_2' })));
    await settle(editPlan('app_1', { slug: 'pc_3', currency: 'USD', paid: true }, form({ name: 'Three', requiresPlan: '' })));
    await settle(editPlan('app_1', { slug: 'pc_3', currency: 'USD', paid: true }, form({ name: 'Three' })));

    expect(calls.map((c) => c.body?.requiresPlan)).toEqual(['pc_2', null, undefined]);
  });

  it('sends the chosen plan on create, and nothing for Any time', async () => {
    const fields = { slug: 'pc_3', name: 'Three', currency: 'USD', amount: '4.99', kind: 'LICENSE', licenseKind: 'PERPETUAL' };
    await settle(createPlan('app_1', form({ ...fields, requiresPlan: 'pc_2' })));
    await settle(createPlan('app_1', form({ ...fields, requiresPlan: '' })));

    expect(calls.map((c) => c.body?.requiresPlan)).toEqual(['pc_2', undefined]);
  });

  it('offers the other plans by name, with Any time first', () => {
    const html = renderToStaticMarkup(
      createElement(RequiredPlanField, {
        id: 'r',
        defaultValue: null,
        plans: [{ slug: 'pc_2', name: 'Two PCs' }],
        labelClass: '',
        inputClass: '',
      }),
    );
    expect(html).toContain('Can only be bought after');
    expect(html).toMatch(/<option value="" selected="">Any time<\/option><option value="pc_2">Two PCs<\/option>/);
  });
});

describe('the note on a plan a customer can skip to', () => {
  const warning = (slug: string, name: string, otherValue: number): PlanLadderWarning => ({
    kind: 'SKIPPABLE_STEP',
    feature: 'max_devices',
    value: 5,
    otherPlan: { slug, name },
    otherValue,
    currency: 'USD',
    amount: 499,
    otherAmount: 499,
  });

  it('names the closest cheaper plan, what the customer gets, and both remedies', () => {
    const text = skippedStepText('Five PCs', [warning('pc_4', 'Four PCs', 4), warning('pc_3', 'Three PCs', 3)]);

    expect(text).toContain('A customer can buy Five PCs');
    expect(text).toContain('without buying Four PCs');
    expect(text).toContain('max_devices 5');
    expect(text).toContain('One more cheaper plan is skipped');
    expect(text).toContain('set "Can only be bought after" to Four PCs, or raise the USD price of Five PCs');
    expect(text).not.toContain('pc_4');
  });

  it('says nothing for a plan with no warning', () => {
    expect(skippedStepText('Two PCs', [])).toBeNull();
  });
});

describe('the note on a plan whose required plan is archived', () => {
  it('names the archived plan and both ways to sell to new customers', () => {
    const text = requiredPlanNotOnSaleText([{ kind: 'REQUIRED_PLAN_NOT_ON_SALE', requiredPlan: { slug: 'pc_1', name: 'One PC' } }]);

    expect(text).toContain('Only customers who already hold One PC can buy this plan');
    expect(text).toContain('reactivate One PC or change "Can only be bought after"');
    expect(text).not.toContain('pc_1');
  });

  it('is not confused with a skippable step', () => {
    expect(skippedStepText('Two PCs', [{ kind: 'REQUIRED_PLAN_NOT_ON_SALE', requiredPlan: { slug: 'pc_1', name: 'One PC' } }])).toBeNull();
    expect(requiredPlanNotOnSaleText([])).toBeNull();
  });
});
