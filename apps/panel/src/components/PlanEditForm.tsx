'use client';

/**
 * Edit an existing plan.
 *
 * The capability was everywhere except here: `plansService.update`, a REST
 * `PATCH`, and the `update_plan` MCP tool all shipped, so an AI agent could
 * correct a plan while the operator who created it could not. The plans table
 * offered only Entitlements / Archive / Reactivate, and a plan created with a
 * typo or a missing price had to be archived and re-created under a NEW slug,
 * because archiving does not release the old one. Reported as #30.
 *
 * ## Why the price fields disappear once a plan is registered
 *
 * A provider price object is immutable once minted, Stripe will not let a
 * `price` change amount, currency or interval, and neither will PayPal. The API
 * enforces this with `PLAN_PRICE_IMMUTABLE`, so rendering those inputs for a
 * registered plan would offer an edit that is refused on submit. The name and
 * metadata are ours alone and stay editable always.
 *
 * That makes this form the documented repair path for the other half of the
 * problem too: a plan whose registration FAILED is un-purchasable and still
 * unregistered, so its price is editable here, fix it, then retry Register.
 */

import * as React from 'react';
import { ActionForm } from './ActionForm';
import { SubmitButton } from './SubmitButton';
import { Banner } from './Banner';
import { savedStateKey } from '@/lib/saved-state-key';
import { formatMoney } from '@/lib/format';
import { checkPlanAmount, minorToMajorText, priceChangeNote } from '@/lib/money-input';
import { amountRule } from '@/lib/price-currencies';
import { CurrencyInput } from './CurrencyCatalog';
import { MoreOptions } from './MoreOptions';
import { RequiredPlanField } from './RequiredPlanField';

const MORE_OPTIONS_ERRORS = new Set(['priority', 'PLAN_PRIORITY_TAKEN', 'PLAN_PRIORITY_NOT_APPLICABLE', 'PLAN_REQUIREMENT_INVALID', 'DEFAULT_PLAN_HAS_REQUIREMENT']);

const ERR: Record<string, string> = {
  missing: 'Name cannot be empty.',
  amount:
    'That amount cannot be saved. A price cannot be negative. Type it the way it is written in the currency shown, such as 19.99. A currency with no decimals (JPY) takes a whole number, and so do HUF, TWD and MGA. After changing the currency, type the amount again.',
  priority: 'Priority is a whole number from 0 to 1,000,000, or empty for an add-on.',
  trialDays: 'The free trial is a whole number of days from 1 to 365, or empty for none.',
  confirmFree:
    'Nothing was saved. A price of 0 makes this plan free, so it needs your yes first. Type 0 again and press Make it free, or keep the price.',
  PLAN_PRIORITY_NOT_APPLICABLE:
    'A credit pack or a licence is a one-off purchase and cannot be ranked. Leave priority empty.',
  PLAN_PRIORITY_TAKEN:
    'Another plan already has that priority. Pick a number no other plan uses, or change the other plan first.',
  PLAN_REQUIREMENT_INVALID:
    'That plan cannot be the one to buy first: it is this plan, it is no longer in this product, or it can itself only be bought after this one. Pick another plan, or Any time.',
  DEFAULT_PLAN_HAS_REQUIREMENT:
    'This is the free plan every signed-in customer gets, so it cannot be bought only after another plan. Leave "Can only be bought after" on Any time.',
  PLAN_NOT_FOUND: 'That plan no longer exists.',
  PLAN_PRICE_IMMUTABLE:
    'This plan is registered with the payment provider, so its price can no longer change. Archive it and create a replacement at the new price.',
  PLAN_NOT_REGISTERED_WITH_PROVIDER:
    'This plan has no provider price yet, so it cannot be published. Register it first.',
  TENANT_ROLE_INSUFFICIENT: 'Changing plans needs Billing and payments or Full access to this product.',
  APP_ACCESS_DENIED: 'Changing plans needs Billing and payments or Full access to this product.',
};

export interface EditablePlan {
  slug: string;
  name: string;
  /** The default price, or null for a plan with no flat price. */
  price: { amount: number; currency: string } | null;
  /** The currency offered for a plan with no flat price: the Application's reporting currency. */
  unpricedCurrency: string;
  interval: 'MONTH' | 'YEAR';
  /** Rank among the ranked plans, or null for an add-on. */
  priority: number | null;
  /** Price is only editable while no provider price exists. */
  priceEditable: boolean;
  /** Slug of the plan a customer must hold before buying this one, or null. */
  requiresPlan: string | null;
  /** Licence plans only: days of the free trial without an account, or null for none. */
  licenseTrialDays?: number | null;
}

export function PlanEditForm({
  plan,
  otherPlans,
  action,
  error,
  priceNote = priceChangeNote('checkout'),
}: {
  plan: EditablePlan;
  /** The product's other plans, offered for "Can only be bought after". */
  otherPlans: ReadonlyArray<{ slug: string; name: string }>;
  action: (formData: FormData) => void | Promise<void>;
  error?: string | undefined;
  /** What a price change does to current subscribers, from `priceChangeNote`. */
  priceNote?: string;
}): React.JSX.Element {
  const label = 'block text-xs font-medium text-[var(--color-muted-fg)]';
  const input =
    'mt-1 w-full rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1.5 text-sm text-[var(--color-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_srgb,var(--color-primary)_50%,transparent)]';

  const startCurrency = plan.price?.currency ?? plan.unpricedCurrency;
  const startAmount = plan.price ? (minorToMajorText(plan.price.amount, plan.price.currency) ?? '') : '0';
  const [currency, setCurrency] = React.useState(startCurrency);
  // Held in state so a refused amount stays in the field: React resets an
  // uncontrolled input to its default after every action submit.
  const [amount, setAmount] = React.useState(startAmount);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [freeQuestion, setFreeQuestion] = React.useState<string | null>(null);
  const confirmedFree = React.useRef(false);
  const confirmFreeInput = React.useRef<HTMLInputElement>(null);
  const amountHintId = React.useId();

  function beforeSubmit(e: React.SubmitEvent<HTMLFormElement>): void {
    if (!plan.priceEditable) return;
    const check = checkPlanAmount({ name: plan.name, paid: plan.price !== null }, amount, currency);
    if (check.kind === 'invalid') {
      e.preventDefault();
      setProblem(check.message);
      return;
    }
    setProblem(null);
    if (check.kind === 'make-free' && !confirmedFree.current) {
      e.preventDefault();
      setFreeQuestion(check.question);
      return;
    }
    confirmedFree.current = false;
    setFreeQuestion(null);
  }

  return (
    <ActionForm key={savedStateKey(plan)} action={action} onSubmit={beforeSubmit} className="space-y-4">
      {error && <Banner tone="error">{ERR[error] ?? 'Could not save the plan.'}</Banner>}
      <input ref={confirmFreeInput} type="hidden" name="confirmFree" defaultValue="" />

      <div>
        <label className={label} htmlFor="plan-edit-name">
          Display name
        </label>
        <input
          id="plan-edit-name"
          name="name"
          defaultValue={plan.name}
          required
          maxLength={120}
          className={input}
        />
        <p className="mt-1 text-xs text-[var(--color-muted-fg)]">
          Shown on your pricing page and in the customer portal.
        </p>
      </div>

      {plan.priceEditable ? (
        <div className="grid grid-cols-3 gap-3">
          <div>
            <label className={label} htmlFor="plan-edit-amount">
              Amount
            </label>
            <input
              id="plan-edit-amount"
              name="amount"
              type="text"
              inputMode="decimal"
              value={amount}
              onChange={(e) => {
                setAmount(e.currentTarget.value);
                setProblem(null);
                setFreeQuestion(null);
              }}
              placeholder="9.99"
              aria-describedby={amountHintId}
              aria-invalid={problem !== null || undefined}
              className={`${input} font-mono`}
            />
          </div>
          <div>
            <label className={label}>
              Currency
              <CurrencyInput name="currency" value={currency} onChange={setCurrency} required className={input} />
            </label>
          </div>
          <div>
            <label className={label} htmlFor="plan-edit-interval">
              Interval
            </label>
            <select
              id="plan-edit-interval"
              name="interval"
              defaultValue={plan.interval}
              className={input}
            >
              <option value="MONTH">Monthly</option>
              <option value="YEAR">Yearly</option>
            </select>
          </div>
          <p id={amountHintId} className="col-span-3 text-xs text-[var(--color-muted-fg)]">
            {amountRule(currency) ??
              `Type the amount as it is written: 19.99 for ${formatMoney(1999, 'USD')}, a whole number for a currency with no decimals.`}{' '}
            {currency !== startCurrency && 'After changing the currency, type the amount again.'}
          </p>
          {problem && (
            <p role="alert" className="col-span-3 text-xs font-medium text-red-700 dark:text-red-400">
              {problem}
            </p>
          )}
          <p className="col-span-3 text-xs text-[var(--color-muted-fg)]">{priceNote}</p>
          {freeQuestion && (
            <div role="alertdialog" aria-label={freeQuestion} className="col-span-3 space-y-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2">
              <p className="text-sm font-medium text-[var(--color-fg)]">{freeQuestion}</p>
              <p className="text-xs text-[var(--color-muted-fg)]">An amount of 0 makes the plan free. {priceNote}</p>
              <div className="flex gap-2">
                {/* Not a submit button: Enter in a field presses the form's first
                    submit button, and that must stay Save changes, which asks again. */}
                <button
                  type="button"
                  onClick={(e) => {
                    confirmedFree.current = true;
                    if (confirmFreeInput.current) confirmFreeInput.current.value = '1';
                    e.currentTarget.form?.requestSubmit();
                  }}
                  className="rounded-md bg-[var(--color-primary)] px-3 py-1.5 text-xs font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)]"
                >
                  Make it free
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAmount(startAmount);
                    setFreeQuestion(null);
                  }}
                  className="rounded-md border border-[var(--color-border)] px-3 py-1.5 text-xs font-medium text-[var(--color-fg)]"
                >
                  Keep the price
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div>
          <span className={label}>Price</span>
          <p className="mt-1 text-sm text-[var(--color-fg)]">
            {plan.price ? formatMoney(plan.price.amount, plan.price.currency) : 'No flat price'} /{' '}
            {plan.interval.toLowerCase()}
          </p>
          <p className="mt-1 text-xs text-[var(--color-muted-fg)]">
            Locked. Your payment provider holds a price for this plan, and it cannot be
            changed there. To sell at a different price, archive this plan and
            create a replacement.
          </p>
          <p className="mt-1 text-xs text-[var(--color-muted-fg)]">{priceNote}</p>
        </div>
      )}

      {plan.licenseTrialDays !== undefined && (
        <div>
          <label className={label} htmlFor="plan-edit-trial-days">
            Free trial without an account (days)
          </label>
          <input
            id="plan-edit-trial-days"
            name="licenseTrialDays"
            type="number"
            min={1}
            max={365}
            step={1}
            defaultValue={plan.licenseTrialDays ?? ''}
            placeholder="None"
            className={`${input} sm:w-40`}
          />
          <p className="mt-1 text-xs text-[var(--color-muted-fg)]">
            Your software can start it once on each computer, with no card and no sign-up. Leave it
            empty for no such trial. Trials already started run to their end.
          </p>
        </div>
      )}

      <MoreOptions
        form="plan-edit"
        summary="Slug, priority, bought after"
        mustOpen={plan.priority !== null || plan.requiresPlan !== null || (error !== undefined && MORE_OPTIONS_ERRORS.has(error))}
      >
        <div>
          <span className={label}>Slug</span>
          <p className="mt-1 font-mono text-sm text-[var(--color-fg)]">{plan.slug}</p>
          <p className="mt-1 text-xs text-[var(--color-muted-fg)]">
            The short name your code uses for this plan. It cannot change, because your code
            sends it to checkout and reads it back from a subscription. An archived plan keeps
            its slug for the same reason.
          </p>
        </div>

        <div>
          <label className={label} htmlFor="plan-edit-priority">
            Priority
          </label>
          <input
            id="plan-edit-priority"
            name="priority"
            type="number"
            min={0}
            max={1000000}
            step={1}
            defaultValue={plan.priority ?? ''}
            placeholder="None"
            className={`${input} sm:w-40`}
          />
          <p className="mt-1 text-xs text-[var(--color-muted-fg)]">
            When a customer holds more than one plan with a priority, only the one with the
            highest number applies. Leave it empty for an add-on, which always applies on top.
            No two plans can share a number.
          </p>
        </div>

        <RequiredPlanField id="plan-edit-requires" defaultValue={plan.requiresPlan} plans={otherPlans} labelClass={label} inputClass={`${input} sm:w-72`} />
      </MoreOptions>

      <div className="flex justify-end">
        <SubmitButton pendingLabel="Saving…">Save changes</SubmitButton>
      </div>
    </ActionForm>
  );
}
