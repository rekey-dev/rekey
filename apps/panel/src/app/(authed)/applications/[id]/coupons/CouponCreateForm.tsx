'use client';

import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Field, fieldInputCls } from '@/components/Field';
import { SubmitButton } from '@/components/SubmitButton';
import { CouponCapFields, CouponEndFields } from './CouponLimitFields';
import { COUPON_CAP_ERRORS } from '@/lib/coupon-form';
import { CouponTermsFields, type CouponPlanOption } from './CouponTermsFields';

/**
 * The new-coupon form. A client component so that a refused save keeps every
 * field: React resets uncontrolled fields after a form's action runs. The
 * page remounts it after a successful create, which is what empties it.
 */
export function CouponCreateForm({
  action,
  plans,
  reportingCurrency,
  hasCheckout,
  canRepeat,
  error,
  children,
}: {
  action: (formData: FormData) => void | Promise<void>;
  plans: readonly CouponPlanOption[];
  reportingCurrency: string;
  /** False when the product sells only through the owner's own billing system, where Rekey runs no checkout. */
  hasCheckout: boolean;
  canRepeat: boolean;
  /** The code of the last refusal, to open More options when it is about a field in there. */
  error?: string | undefined;
  /** The error banner for the last refused save. */
  children?: React.ReactNode;
}): React.JSX.Element {
  const [code, setCode] = React.useState('');

  return (
    <ActionForm action={action} className="space-y-4">
      {children}
      <Field
        label="Code"
        required
        hint={hasCheckout ? 'What a buyer types at checkout. Not case-sensitive.' : 'The code itself. Not case-sensitive.'}
      >
        <input
          type="text"
          name="code"
          required
          placeholder="LAUNCH50"
          maxLength={40}
          autoFocus
          value={code}
          onChange={(e) => setCode(e.currentTarget.value)}
          className={`${fieldInputCls} font-mono uppercase`}
        />
      </Field>
      <CouponTermsFields
        form="coupon-create"
        hasCheckout={hasCheckout}
        canRepeat={canRepeat}
        plans={plans}
        reportingCurrency={reportingCurrency}
        more={<CouponCapFields />}
        moreMustOpen={error !== undefined && COUPON_CAP_ERRORS.has(error)}
      >
        <CouponEndFields />
      </CouponTermsFields>
      <p className="text-xs text-[var(--color-muted-fg)]">
        Everything here except the code and the kind of discount can be edited later.
      </p>
      <SubmitButton pendingLabel="Adding coupon…">Add coupon</SubmitButton>
    </ActionForm>
  );
}
