'use client';

import { keepSelectDefault } from '@/lib/select-default';
import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { Banner } from '@/components/Banner';
import { ApiErrorText } from '@/components/api-error';

type Kind = 'FEATURE' | 'CREDIT' | 'LICENSE' | 'USAGE';

const inputCls =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

const ERR: Record<string, string> = {
  PLAN_ENTITLEMENT_INVALID: 'This item is missing a field its kind needs.',
  PLAN_ENTITLEMENT_NOT_FOUND: 'That item is no longer on this plan.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can change what a plan includes.',
};

/**
 * Add/update one plan entitlement. Client component so the field set follows
 * the chosen kind. The write is a server action passed in as `action`.
 */
export function EntitlementForm({
  action,
  error,
  errorDetail,
  errorFix,
}: {
  action: (formData: FormData) => void | Promise<void>;
  error?: string | undefined;
  /** The API's own message and fix for `error`, which say what to change. */
  errorDetail?: string | undefined;
  errorFix?: string | undefined;
}): React.JSX.Element {
  const [kind, setKind] = React.useState<Kind>('FEATURE');

  return (
    <ActionForm action={action} className="space-y-3">
      <p className="text-xs text-[var(--color-muted-fg)]">
        Add what a buyer gets with this plan: features, extra licences, usage allowances or
        bonus credits. Optional.
      </p>
      {error && (
        <Banner tone="error">
          <ApiErrorText
            code={error}
            detail={errorDetail}
            fix={errorFix}
            fallback={ERR[error] ?? 'Something went wrong. Please try again.'}
          />
        </Banner>
      )}
      <label className="block space-y-1">
        <span className="text-xs font-medium">Kind</span>
        <select ref={keepSelectDefault(kind)} name="kind" value={kind} onChange={(e) => setKind(e.target.value as Kind)} className={inputCls}>
          <option value="FEATURE">Feature (on or off, a number or text)</option>
          <option value="CREDIT">Credits (granted each billing period)</option>
          <option value="LICENSE">Licence</option>
          <option value="USAGE">Usage allowance (units included each month)</option>
        </select>
      </label>

      {kind === 'FEATURE' && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <label className="block space-y-1 sm:col-span-1">
            <span className="text-xs font-medium">Key</span>
            <input type="text" name="key" required placeholder="advanced_reporting" className={`${inputCls} font-mono`} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Type</span>
            <select name="valueType" defaultValue="BOOL" className={inputCls}>
              <option value="BOOL">On or off</option>
              <option value="INT">Number</option>
              <option value="STRING">Text</option>
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Value</span>
            <input type="text" name="value" required placeholder="true / 50 / pro" className={`${inputCls} font-mono`} />
          </label>
          <p className="text-xs text-[var(--color-muted-fg)] sm:col-span-3">
            On or off takes <code className="font-mono">true</code> or <code className="font-mono">false</code>. For a
            name such as <code className="font-mono">pro</code>, choose Text.
          </p>
        </div>
      )}

      {kind === 'CREDIT' && (
        <label className="block space-y-1">
          <span className="text-xs font-medium">Credits per billing period</span>
          <input type="number" name="quantity" required min={1} placeholder="500" className={`${inputCls} font-mono`} />
        </label>
      )}

      {kind === 'LICENSE' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block space-y-1">
            <span className="text-xs font-medium">Licence type</span>
            <select name="licenseKind" defaultValue="SEATS" className={inputCls}>
              <option value="PERPETUAL">Perpetual</option>
              <option value="TIMED">Timed</option>
              <option value="SEATS">Seats</option>
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Seats (for the Seats type)</span>
            <input type="number" name="quantity" min={1} placeholder="5" className={`${inputCls} font-mono`} />
          </label>
        </div>
      )}

      {kind === 'USAGE' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block space-y-1">
            <span className="text-xs font-medium">Meter</span>
            <input type="text" name="key" required placeholder="api_calls" className={`${inputCls} font-mono`} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Included units per month</span>
            <input type="number" name="quantity" required min={0} placeholder="10000" className={`${inputCls} font-mono`} />
            <span className="block text-xs text-[var(--color-muted-fg)]">
              0 with a price below charges from the first unit. A price of 0
              counts use without charging.
            </span>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Credits per unit past the allowance</span>
            <input
              type="number"
              name="creditsPerUnit"
              min={0}
              placeholder="Leave empty for a hard cap"
              className={`${inputCls} font-mono`}
            />
            <span className="block text-xs text-[var(--color-muted-fg)]">
              Empty means use past the allowance is refused. Set it, and the extra
              use is taken from the subscriber&apos;s credits instead.
            </span>
          </label>
        </div>
      )}

      <SubmitButton pendingLabel="Saving…">Save item</SubmitButton>
      <p className="text-xs text-[var(--color-muted-fg)]">
        Saving an item with the same kind and key replaces it. A usage allowance
        with no price is a hard limit: use past the included units in a calendar
        month is refused, and your software gets the error USAGE_QUOTA_EXCEEDED.
        With a price, the extra use is taken from the subscriber&apos;s credits.
        It is refused the same way when they do not have enough, so the balance
        never goes below zero.
      </p>
    </ActionForm>
  );
}
