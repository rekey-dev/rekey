import { describe, expect, it } from 'vitest';
import { ladderWarnings, type LadderPlan } from '../src/modules/plans/plan-ladder.js';

function step(devices: number, amount: number, extra: Partial<LadderPlan> = {}): LadderPlan {
  return {
    id: `id_${devices}`,
    slug: `pc_${devices}`,
    name: `${devices} PCs`,
    priority: null,
    active: true,
    requiresPlanId: null,
    defaultCurrency: 'USD',
    prices: new Map([['USD', amount]]),
    intFeatures: new Map([['max_devices', devices]]),
    ...extra,
  };
}

const warnedSlugs = (plans: LadderPlan[]): string[] => {
  const warnings = ladderWarnings(plans);
  return plans.filter((p) => warnings.has(p.id)).map((p) => p.slug);
};

const skipped = (plans: LadderPlan[], id: string) =>
  (ladderWarnings(plans).get(id) ?? []).flatMap((w) => (w.kind === 'SKIPPABLE_STEP' ? [w] : []));

describe('ladderWarnings', () => {
  it('warns on three of four steps sold at one price', () => {
    const plans = [2, 3, 4, 5].map((n) => step(n, 499));

    expect(warnedSlugs(plans)).toEqual(['pc_3', 'pc_4', 'pc_5']);
    expect(skipped(plans, 'id_5').map((w) => w.otherPlan.slug)).toEqual(['pc_4', 'pc_3', 'pc_2']);
    expect(ladderWarnings(plans).get('id_3')).toEqual([
      { kind: 'SKIPPABLE_STEP', feature: 'max_devices', value: 3, otherPlan: { slug: 'pc_2', name: '2 PCs' }, otherValue: 2, currency: 'USD', amount: 499, otherAmount: 499 },
    ]);
  });

  it('warns on nothing once each step requires the previous one', () => {
    const plans = [1, 2, 3, 4, 5].map((n) => step(n, 499, n > 1 ? { requiresPlanId: `id_${n - 1}` } : {}));

    expect(warnedSlugs(plans)).toEqual([]);
  });

  it('warns on nothing when each step costs more than the one below', () => {
    const plans = [2, 3, 4, 5].map((n) => step(n, 499 * (n - 1)));

    expect(warnedSlugs(plans)).toEqual([]);
  });

  it('compares only prices in the same currency', () => {
    expect(warnedSlugs([step(2, 499), step(3, 499, { defaultCurrency: 'EUR', prices: new Map([['EUR', 499]]) })])).toEqual([]);
  });

  it('warns in any currency both plans share, naming it, when the defaults differ', () => {
    const two = step(2, 499, { defaultCurrency: 'EUR', prices: new Map([['EUR', 499], ['USD', 499]]) });
    const three = step(3, 999, { prices: new Map([['USD', 999], ['GBP', 100]]) });
    const four = step(4, 999, { prices: new Map([['USD', 999], ['GBP', 399]]) });

    expect(skipped([two, three], 'id_3')).toEqual([]);
    expect(skipped([three, four], 'id_4')).toEqual([
      { kind: 'SKIPPABLE_STEP', feature: 'max_devices', value: 4, otherPlan: { slug: 'pc_3', name: '3 PCs' }, otherValue: 3, currency: 'USD', amount: 999, otherAmount: 999 },
    ]);
    const cheaperInGbp = step(4, 1999, { prices: new Map([['USD', 1999], ['GBP', 50]]) });
    expect(skipped([three, cheaperInGbp], 'id_4').map((w) => [w.currency, w.amount, w.otherAmount])).toEqual([['GBP', 50, 100]]);
  });

  it('leaves out ranked plans and plans with no flat price', () => {
    expect(warnedSlugs([step(2, 499), step(3, 499, { priority: 1 })])).toEqual([]);
    expect(warnedSlugs([step(2, 499), step(3, 499, { defaultCurrency: null, prices: new Map() })])).toEqual([]);
  });

  it('warns on a cheaper plan granting more', () => {
    expect(warnedSlugs([step(2, 999), step(3, 499)])).toEqual(['pc_3']);
  });

  it('ends on a requirement chain that loops', () => {
    const plans = [step(2, 499, { requiresPlanId: 'id_3' }), step(3, 499, { requiresPlanId: 'id_2' }), step(4, 499)];

    expect(warnedSlugs(plans)).toEqual(['pc_4']);
  });

  it('warns on an active plan whose required plan is archived, and on nothing archived', () => {
    const plans = [step(1, 499, { active: false }), step(2, 999, { requiresPlanId: 'id_1' }), step(3, 1999, { active: false, requiresPlanId: 'id_1' })];

    expect(ladderWarnings(plans).get('id_2')).toEqual([{ kind: 'REQUIRED_PLAN_NOT_ON_SALE', requiredPlan: { slug: 'pc_1', name: '1 PCs' } }]);
    expect(warnedSlugs(plans)).toEqual(['pc_2']);
  });

  it('leaves archived plans out of the steps', () => {
    expect(warnedSlugs([step(2, 499, { active: false }), step(3, 499)])).toEqual([]);
  });
});
