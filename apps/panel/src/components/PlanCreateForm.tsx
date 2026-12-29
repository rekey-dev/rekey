'use client';

/**
 * Plan-create form. Lives in a client component because the field set
 * changes based on the chosen `kind`:
 *   - SUBSCRIPTION → amount + interval
 *   - LICENSE      → amount + interval + licenseKind + (expires-days | seats)
 *   - USAGE        → amount (base fee) + interval + meterSlug
 *
 * The kind selector is presented as three big radio cards at the top, easier
 * to read than a dropdown and shows the trade-offs upfront.
 */

import { Icon } from '@/components/Icon';
import { keepSelectDefault } from '@/lib/select-default';
import * as React from 'react';
import { amountHint } from '@/lib/plan-amount-hint';
import { ActionForm } from './ActionForm';
import { CurrencyInput } from './CurrencyCatalog';
import { SubmitButton } from './SubmitButton';
import { Banner } from './Banner';
import { errorMessage } from '@/lib/error-message';
import { MoreOptions } from './MoreOptions';
import { RequiredPlanField } from './RequiredPlanField';

interface MeterOption {
  slug: string;
  name: string;
}

const ERR: Record<string, string> = {
  missing: 'Required fields are empty.',
  PLAN_SLUG_INVALID: 'Slug must be lowercase letters, digits, hyphens, or underscores.',
  PLAN_SLUG_TAKEN: 'Another plan in this product already uses that slug.',
  PLAN_LICENSE_KIND_REQUIRED: 'Pick a licence type: Perpetual, Timed or Seats.',
  PLAN_LICENSE_DURATION_REQUIRED: 'A Timed licence needs a length in days.',
  PLAN_LICENSE_SEATS_REQUIRED: 'A Seats licence needs a number of seats.',
  PLAN_USAGE_CONFIG_REQUIRED: 'A usage plan needs a meter.',
  PLAN_USAGE_METER_UNKNOWN: 'That meter is not in this product. Add it under Developers, Meters.',
  PLAN_CREDITS_AMOUNT_REQUIRED: 'A credit pack needs the number of credits each purchase adds.',
  PLAN_REQUIREMENT_INVALID: 'That plan is no longer in this product. Pick another plan under "Can only be bought after", or Any time.',
  TENANT_ROLE_INSUFFICIENT: 'You cannot create plans in this product. Ask an owner or admin for Billing and payments or Full access to it.',
};

const MORE_OPTIONS_ERRORS = new Set(['priority', 'PLAN_PRIORITY_TAKEN', 'PLAN_PRIORITY_NOT_APPLICABLE', 'PLAN_ENTITLEMENT_INVALID', 'PLAN_ENTITLEMENT_NOT_FOUND', 'PLAN_REQUIREMENT_INVALID']);

type Kind = 'SUBSCRIPTION' | 'LICENSE' | 'USAGE' | 'CREDIT';

// Bundle builder: PlanEntitlements attached to the plan at creation.
type EntKind = 'FEATURE' | 'CREDIT' | 'LICENSE' | 'USAGE';
interface EntDraft {
  kind: EntKind;
  key?: string;
  valueType?: 'BOOL' | 'INT' | 'STRING';
  value?: string;
  quantity?: number;
  licenseKind?: 'PERPETUAL' | 'TIMED' | 'SEATS';
}

/**
 * The add-on fields as the operator has them right now, before "+ Add item"
 * has turned them into a row.
 */
export interface PendingAddOn {
  kind: EntKind;
  key: string;
  value: string;
  quantity: string;
  licenseKind: 'PERPETUAL' | 'TIMED' | 'SEATS';
}

/**
 * What the operator has typed into the add-on fields that is not in the
 * bundle yet, named the way the fieldset names it, or null when those fields
 * are empty.
 *
 * Only the inputs the chosen kind actually renders count. `eKey` and `eQty`
 * are shared across kinds and keep their contents when the kind changes, so a
 * key left over from a half-built USAGE row must not make a PERPETUAL license
 * look half-typed.
 *
 * Exported because this is the whole of the rule, and a test can hold it to
 * that without a browser.
 */
export function pendingAddOn(d: PendingAddOn): string | null {
  const typed = (...values: string[]): boolean => values.some((v) => v.trim() !== '');
  switch (d.kind) {
    case 'FEATURE':
      return typed(d.key, d.value) ? 'feature flag' : null;
    case 'CREDIT':
      return typed(d.quantity) ? 'credit grant' : null;
    case 'USAGE':
      return typed(d.key, d.quantity) ? 'usage allowance' : null;
    case 'LICENSE':
      // PERPETUAL and TIMED render no inputs at all, so there is nothing an
      // operator could have typed and nothing to lose.
      return d.licenseKind === 'SEATS' && typed(d.quantity) ? 'seat licence' : null;
  }
}

function entDraftLabel(e: EntDraft): string {
  switch (e.kind) {
    case 'FEATURE':
      return `feature ${e.key}=${e.value}`;
    case 'CREDIT':
      return `${e.quantity} credits each period`;
    case 'LICENSE':
      return e.licenseKind === 'SEATS' ? `${e.quantity ?? 0}-seat licence` : `${e.licenseKind?.toLowerCase()} licence`;
    case 'USAGE':
      return `${e.key}: ${e.quantity} included each month`;
    default:
      return e.kind;
  }
}

const KIND_CARDS: Array<{
  value: Kind;
  title: string;
  blurb: string;
  icon: React.ReactNode;
}> = [
  {
    value: 'SUBSCRIPTION',
    title: 'Subscription',
    blurb: 'A repeating charge for ongoing access. The usual choice.',
    icon: (
      <Icon name="refresh-cw" />
    ),
  },
  {
    value: 'LICENSE',
    title: 'Licence',
    blurb: 'One purchase gives the buyer a licence key for your software. It can last forever, end on a date, or cover a set number of computers.',
    icon: (
      <Icon name="key" />
    ),
  },
  {
    value: 'USAGE',
    title: 'Usage',
    blurb: 'Charge for each unit used, counted by a meter.',
    icon: (
      <Icon name="chart-column" />
    ),
  },
  {
    value: 'CREDIT',
    title: 'Credit pack',
    blurb: 'One purchase adds prepaid credits. Your software spends them per unit, such as one per lead.',
    icon: (
      <Icon name="coins" />
    ),
  },
];

export function PlanCreateForm({
  action,
  meters,
  plans,
  defaultCurrency,
  error,
}: {
  action: (formData: FormData) => Promise<void>;
  meters: MeterOption[];
  /** The product's plans, offered for "Can only be bought after". */
  plans: ReadonlyArray<{ slug: string; name: string }>;
  /** The currency the form starts on: the Application's reporting currency. */
  defaultCurrency: string;
  error?: string;
}): React.JSX.Element {
  const [kind, setKind] = React.useState<Kind>('SUBSCRIPTION');
  const [requiresPlan, setRequiresPlan] = React.useState('');
  const [licenseKind, setLicenseKind] = React.useState<'PERPETUAL' | 'TIMED' | 'SEATS'>('PERPETUAL');

  const [amount, setAmount] = React.useState('');
  const [currency, setCurrency] = React.useState(defaultCurrency);
  const hint = amountHint(kind, amount, currency);

  // Bundle builder state. The list is serialized into a hidden `entitlements`
  // input and applied (one PUT each) by the server action after the plan is
  // created, so a Subscription can ship with credits / usage caps / licenses /
  // feature flags in a single submit.
  const [ents, setEnts] = React.useState<EntDraft[]>([]);
  const [eKind, setEKind] = React.useState<EntKind>('CREDIT');
  const [eKey, setEKey] = React.useState('');
  const [eValueType, setEValueType] = React.useState<'BOOL' | 'INT' | 'STRING'>('BOOL');
  const [eValue, setEValue] = React.useState('');
  const [eQty, setEQty] = React.useState('');
  const [eLicenseKind, setELicenseKind] = React.useState<'PERPETUAL' | 'TIMED' | 'SEATS'>('SEATS');

  const addEnt = (): void => {
    let d: EntDraft | null = null;
    if (eKind === 'FEATURE') {
      if (!eKey.trim() || !eValue.trim()) return;
      d = { kind: 'FEATURE', key: eKey.trim(), valueType: eValueType, value: eValue.trim() };
    } else if (eKind === 'CREDIT') {
      const q = Number(eQty);
      if (!Number.isFinite(q) || q <= 0) return;
      d = { kind: 'CREDIT', quantity: q };
    } else if (eKind === 'LICENSE') {
      const q = Number(eQty);
      // A SEATS license needs a positive seat count, the API rejects it
      // otherwise (PLAN_ENTITLEMENT_INVALID), so guard here before adding.
      if (eLicenseKind === 'SEATS' && (!Number.isFinite(q) || q <= 0)) return;
      d = { kind: 'LICENSE', licenseKind: eLicenseKind, ...(eLicenseKind === 'SEATS' ? { quantity: q } : {}) };
    } else {
      const q = Number(eQty);
      if (!eKey.trim() || !Number.isFinite(q) || q <= 0) return;
      d = { kind: 'USAGE', key: eKey.trim(), quantity: q };
    }
    setEnts((prev) => [...prev, d as EntDraft]);
    setEKey('');
    setEValue('');
    setEQty('');
    setUnadded(null);
  };

  /**
   * An add-on the operator filled in and did not add.
   *
   * Only `ents` is serialised into the hidden `entitlements` field, so a
   * half-finished draft in the fields below was dropped on submit and the plan
   * came back with no entitlements at all. Nothing said so; a reviewer hit this
   * and concluded the feature did not work.
   *
   * Refusing the submit rather than quietly adding the draft: adding it would
   * put an entitlement on a paid plan that the operator never confirmed, and
   * the fields are also where an abandoned idea is left sitting. A refusal can
   * only cost a second click, and it names both ways out.
   */
  const [unadded, setUnadded] = React.useState<string | null>(null);
  const guardUnaddedAddOn = (event: React.SubmitEvent<HTMLFormElement>): void => {
    const pending = pendingAddOn({
      kind: eKind,
      key: eKey,
      value: eValue,
      quantity: eQty,
      licenseKind: eLicenseKind,
    });
    setUnadded(pending);
    if (pending) event.preventDefault();
  };

  return (
    <ActionForm action={action} onSubmit={guardUnaddedAddOn} className="space-y-4">
      {error && (
        <Banner tone="error">
          {errorMessage(ERR, error)}
        </Banner>
      )}

      {/* Kind cards */}
      <fieldset className="space-y-2">
        <legend className="text-xs font-medium text-[var(--color-fg)] mb-1">What is this plan?</legend>
        <div className="grid sm:grid-cols-3 gap-2">
          {KIND_CARDS.map((c) => (
            <label
              key={c.value}
              className={
                'cursor-pointer rounded-lg border p-3 transition-colors ' +
                (kind === c.value
                  ? 'border-[var(--color-primary)] bg-[color-mix(in_srgb,var(--color-primary-soft)_40%,transparent)] ring-1 ring-[color-mix(in_srgb,var(--color-primary)_40%,transparent)]'
                  : 'border-[var(--color-border)] hover:bg-[var(--color-surface-muted)]')
              }
            >
              <input
                type="radio"
                name="kind"
                value={c.value}
                checked={kind === c.value}
                onChange={() => setKind(c.value)}
                className="sr-only"
              />
              <div className="flex items-center gap-2">
                <span className={kind === c.value ? 'text-[var(--color-primary)]' : 'text-[var(--color-faint-fg)]'}>
                  {c.icon}
                </span>
                <span className="text-sm font-medium">{c.title}</span>
              </div>
              <p className="text-[11px] text-[var(--color-muted-fg)] mt-1.5 leading-snug">{c.blurb}</p>
            </label>
          ))}
        </div>
      </fieldset>

      {/* Core fields */}
      <div className="grid grid-cols-2 gap-3">
        <Field label="Slug" required hint="The short name your code uses for this plan at checkout. Lowercase letters, digits, - and _. It cannot change later.">
          <input
            type="text"
            name="slug"
            required
            placeholder="pro_monthly"
            autoFocus
            pattern="^[a-z0-9](?:[a-z0-9_\-]{0,38}[a-z0-9])?$"
            className={`${inputCls} font-mono`}
          />
        </Field>
        <Field label="Name" required hint="Shown to customers at checkout.">
          <input type="text" name="name" required placeholder="Pro" className={inputCls} />
        </Field>
        <Field
          label={kind === 'USAGE' ? 'Base fee' : kind === 'CREDIT' ? 'Pack price' : 'Amount'}
          required
          hint={
            <>
              {hint.example}
              <span aria-live="polite" className="font-medium text-[var(--color-fg)]">
                {hint.live}
              </span>
            </>
          }
        >
          <input
            type="text"
            inputMode="decimal"
            name="amount"
            required
            placeholder={kind === 'USAGE' ? '0' : '9.99'}
            value={amount}
            onChange={(e) => setAmount(e.currentTarget.value)}
            className={`${inputCls} font-mono`}
          />
        </Field>
        <Field label="Currency">
          <CurrencyInput name="currency" value={currency} onChange={setCurrency} required className={inputCls} />
        </Field>
        {kind !== 'CREDIT' && (
          <Field label="Billing interval" hint={kind === 'LICENSE' ? 'Not used for a perpetual licence.' : undefined}>
            <select name="interval" defaultValue="MONTH" className={inputCls}>
              <option value="MONTH">Monthly</option>
              <option value="YEAR">Yearly</option>
            </select>
          </Field>
        )}
      </div>

      {/* LICENSE-kind block */}
      {kind === 'LICENSE' && (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-muted)] p-3 space-y-3">
          <div>
            <p className="text-xs font-medium">Licence</p>
            <p className="text-[11px] text-[var(--color-muted-fg)] mt-0.5">
              When the buyer pays, they get a licence key. Your software checks it
              with <code className="font-mono text-[10px]">POST /api/v1/licenses/verify</code>.
            </p>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <Field label="Licence type">
              <select ref={keepSelectDefault(licenseKind)}
                name="licenseKind"
                value={licenseKind}
                onChange={(e) => setLicenseKind(e.currentTarget.value as typeof licenseKind)}
                className={inputCls}
              >
                <option value="PERPETUAL">Perpetual</option>
                <option value="TIMED">Timed</option>
                <option value="SEATS">Seats</option>
              </select>
            </Field>
            {licenseKind === 'TIMED' && (
              <Field label="Duration (days)" hint="365 = one year">
                <input type="number" name="licenseDurationDays" min={1} placeholder="365" className={`${inputCls} font-mono`} />
              </Field>
            )}
            {licenseKind === 'SEATS' && (
              <Field label="Seats allowed" hint="Computers that can use the key at once">
                <input type="number" name="licenseSeatsAllowed" min={1} placeholder="5" className={`${inputCls} font-mono`} />
              </Field>
            )}
            {licenseKind !== 'TIMED' && (
              <Field label="Updates included (days)" hint="365 = a year of new versions. Empty = every version. The key keeps working either way.">
                <input type="number" name="licenseUpdateDays" min={1} placeholder="Every version" className={`${inputCls} font-mono`} />
              </Field>
            )}
          </div>
          <Field label="Free trial without an account (days)" hint="Your software can start it once on each computer, with no card and no sign-up. Empty = no such trial.">
            <input type="number" name="licenseTrialDays" min={1} max={365} step={1} placeholder="None" className={`${inputCls} font-mono`} />
          </Field>
        </div>
      )}

      {/* USAGE-kind block */}
      {kind === 'USAGE' && (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-muted)] p-3 space-y-3">
          <div>
            <p className="text-xs font-medium">Usage</p>
            <p className="text-[11px] text-[var(--color-muted-fg)] mt-0.5">
              <span className="text-amber-700 dark:text-amber-400">Note:</span> Rekey counts use and
              enforces what the plan includes. It does not report usage to your payment provider, so
              the provider charges only the base fee.
            </p>
          </div>
          {meters.length === 0 ? (
            <p className="text-xs text-amber-700 dark:text-amber-400">
              No meters yet. Add one under <strong>Developers, Meters</strong>, then come back
              here.
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <Field
                label="Meter"
                required
                hint="The plan counts use on this meter. How much is included, and what use past that costs in credits, is set under What is included on this plan."
              >
                <select name="meterSlug" required defaultValue="" className={`${inputCls} font-mono`}>
                  <option value="" disabled>Pick a meter…</option>
                  {meters.map((m) => (
                    <option key={m.slug} value={m.slug}>
                      {m.slug} ({m.name})
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          )}
        </div>
      )}

      {/* CREDIT-kind block */}
      {kind === 'CREDIT' && (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-muted)] p-3 space-y-3">
          <div>
            <p className="text-xs font-medium">Credit pack</p>
            <p className="text-[11px] text-[var(--color-muted-fg)] mt-0.5">
              When the buyer pays, the credits below are added to their balance. Your software spends
              them with <code className="font-mono text-[10px]">POST /api/v1/credits/consume</code>, for
              example one credit per lead. <strong>Amount</strong> above is the price of the pack.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Credits granted" required hint="100 = buyer gets 100 credits per purchase">
              <input type="number" name="creditsAmount" min={1} step={1} placeholder="100" className={`${inputCls} font-mono`} />
            </Field>
          </div>
        </div>
      )}

      <MoreOptions
        form="plan-create"
        summary="Priority, bought after, what is included"
        mustOpen={ents.length > 0 || unadded !== null || requiresPlan !== '' || (error !== undefined && MORE_OPTIONS_ERRORS.has(error))}
      >
        {plans.length > 0 && (
          <RequiredPlanField
            id="plan-create-requires"
            defaultValue={null}
            plans={plans}
            onChange={setRequiresPlan}
            labelClass="block text-xs font-medium"
            inputClass={`${inputCls} mt-1`}
          />
        )}
          {(kind === 'SUBSCRIPTION' || kind === 'USAGE') && (
            <Field
              label="Priority"
              hint="When a customer holds more than one plan with a priority, only the one with the highest number applies. Leave it empty for an add-on, which always applies on top. No two plans can share a number."
            >
              <input
                type="number"
                name="priority"
                min={0}
                max={1000000}
                step={1}
                placeholder="None"
                className={`${inputCls} font-mono`}
              />
            </Field>
          )}
        {/* What is included: items bundled onto the plan at creation */}
        <fieldset className="rounded-lg border border-[var(--color-border)] p-3 space-y-3">
          <legend className="px-1 text-xs font-medium">What is included (optional)</legend>
          <p className="text-[11px] text-[var(--color-muted-fg)] -mt-1">
            What else the buyer gets with this plan: credits, usage limits, licences or features. The
            buyer, or their team account, gets them when the plan starts.
          </p>

          {ents.length > 0 && (
            <ul className="flex flex-wrap gap-1.5">
              {ents.map((e, i) => (
                <li
                  key={i}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[var(--color-surface-muted)] px-2 py-1 text-[11px]"
                >
                  <span>{entDraftLabel(e)}</span>
                  <button
                    type="button"
                    onClick={() => setEnts((p) => p.filter((_, j) => j !== i))}
                    className="text-[var(--color-faint-fg)] hover:text-red-500"
                    aria-label={`Remove ${entDraftLabel(e)}`}
                  >
                    <Icon name="x" size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="space-y-2">
            <select ref={keepSelectDefault(eKind)}
              value={eKind}
              onChange={(e) => setEKind(e.currentTarget.value as EntKind)}
              className={inputCls}
              aria-label="Kind of item"
            >
              <option value="CREDIT">Credits (granted each billing period)</option>
              <option value="USAGE">Usage allowance (units included each month)</option>
              <option value="LICENSE">Licence</option>
              <option value="FEATURE">Feature (on or off, a number or text)</option>
            </select>

            {eKind === 'CREDIT' && (
              <input
                type="number"
                min={1}
                value={eQty}
                onChange={(e) => setEQty(e.currentTarget.value)}
                placeholder="Credits per billing period, e.g. 500"
                className={`${inputCls} font-mono`}
              />
            )}
            {eKind === 'USAGE' && (
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  value={eKey}
                  onChange={(e) => setEKey(e.currentTarget.value)}
                  placeholder="meter, e.g. api_calls"
                  className={`${inputCls} font-mono`}
                />
                <input
                  type="number"
                  min={1}
                  value={eQty}
                  onChange={(e) => setEQty(e.currentTarget.value)}
                  placeholder="Included units per month, e.g. 10000"
                  className={`${inputCls} font-mono`}
                />
              </div>
            )}
            {eKind === 'LICENSE' && (
              <div className="grid grid-cols-2 gap-2">
                <select ref={keepSelectDefault(eLicenseKind)}
                  value={eLicenseKind}
                  onChange={(e) => setELicenseKind(e.currentTarget.value as 'PERPETUAL' | 'TIMED' | 'SEATS')}
                  className={inputCls}
                >
                  <option value="SEATS">Seats</option>
                  <option value="PERPETUAL">Perpetual</option>
                  <option value="TIMED">Timed</option>
                </select>
                {eLicenseKind === 'SEATS' && (
                  <input
                    type="number"
                    min={1}
                    value={eQty}
                    onChange={(e) => setEQty(e.currentTarget.value)}
                    placeholder="seats, e.g. 5"
                    className={`${inputCls} font-mono`}
                  />
                )}
              </div>
            )}
            {eKind === 'FEATURE' && (
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="text"
                  value={eKey}
                  onChange={(e) => setEKey(e.currentTarget.value)}
                  placeholder="key, e.g. advanced_reporting"
                  className={`${inputCls} font-mono`}
                />
                <select ref={keepSelectDefault(eValueType)}
                  value={eValueType}
                  onChange={(e) => setEValueType(e.currentTarget.value as 'BOOL' | 'INT' | 'STRING')}
                  className={inputCls}
                >
                  <option value="BOOL">On or off</option>
                  <option value="INT">Number</option>
                  <option value="STRING">Text</option>
                </select>
                <input
                  type="text"
                  value={eValue}
                  onChange={(e) => setEValue(e.currentTarget.value)}
                  placeholder="true / 50 / pro"
                  className={`${inputCls} font-mono`}
                />
              </div>
            )}

            <button
              type="button"
              onClick={addEnt}
              className="rounded-md border border-[var(--color-border)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-surface-muted)]"
            >
              + Add item
            </button>

            {unadded && (
              <Banner tone="warning">
                There is a {unadded} in the fields above that has not been added to this plan yet.
                Press <strong>+ Add item</strong> to include it, or clear those fields to leave it
                out. The plan was not created.
              </Banner>
            )}
          </div>

          {/* Serialized for the server action, applied (one PUT each) after create. */}
          <input type="hidden" name="entitlements" value={JSON.stringify(ents)} />
        </fieldset>
      </MoreOptions>

      <SubmitButton
        pendingLabel="Creating plan…"
        className="w-full rounded-md bg-[var(--color-primary)] px-4 py-2.5 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] disabled:opacity-60 disabled:cursor-not-allowed"
      >
        Create plan
      </SubmitButton>
    </ActionForm>
  );
}

const inputCls =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

function Field({
  label,
  hint,
  required,
  children,
}: {
  label: string;
  hint?: React.ReactNode;
  required?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <label className="block space-y-1">
      <span className="text-xs font-medium">
        {label}
        {required && <span className="text-[var(--color-primary)] ml-0.5">*</span>}
      </span>
      {children}
      {hint && <span className="block text-xs text-[var(--color-muted-fg)]">{hint}</span>}
    </label>
  );
}
