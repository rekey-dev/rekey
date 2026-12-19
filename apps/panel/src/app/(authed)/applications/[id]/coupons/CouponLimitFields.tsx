'use client';

/**
 * When a coupon ends and how often it may be redeemed, shared by the create
 * and edit coupon forms. The end stays in view; the caps sit under More
 * options. Every field is held in state, so a refused save keeps what was
 * typed.
 */

import * as React from 'react';
import { Field, fieldInputCls } from '@/components/Field';
import { COUPON_END_CHOICES, couponEndFor, type CouponEndChoice } from '@/lib/coupon-form';

export interface CouponLimitsInitial {
  /** ISO 8601, or null for a coupon that never ends. */
  endsAt: string | null;
  maxRedemptions: number | null;
  maxRedemptionsPerUser: number | null;
}

const NONE: CouponLimitsInitial = { endsAt: null, maxRedemptions: null, maxRedemptionsPerUser: null };

/** An instant as a `datetime-local` input writes it, in the browser's own time zone. */
function localText(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

function instantOf(local: string): string {
  const at = new Date(local);
  return local === '' || Number.isNaN(at.getTime()) ? '' : at.toISOString();
}

export function CouponEndFields({ initial = NONE }: { initial?: CouponLimitsInitial }): React.JSX.Element {
  // The instant is what is submitted. It is worked out here, in the browser,
  // because the server does not know which time zone the operator typed in.
  const [endsAt, setEndsAt] = React.useState(initial.endsAt ?? '');
  const [local, setLocal] = React.useState('');
  const endsLabelId = React.useId();
  // After mount, so the server render and the browser agree before the local time is shown.
  React.useEffect(() => {
    setLocal(initial.endsAt === null ? '' : localText(initial.endsAt));
  }, [initial.endsAt]);

  // Buttons, not a select: the dialog resets its forms when it opens, and a
  // reset select would show its first choice while the state held another.
  const [choice, setChoice] = React.useState<CouponEndChoice>(initial.endsAt === null ? 'never' : 'custom');

  function choose(next: CouponEndChoice): void {
    setChoice(next);
    if (next === 'custom') return;
    const end = couponEndFor(next, new Date());
    setEndsAt(end ?? '');
    setLocal(end === null ? '' : localText(end));
  }

  return (
    <div className="space-y-2">
      <span className="text-xs font-medium text-[var(--color-fg)]" id={endsLabelId}>
        Ends
      </span>
      <div role="group" aria-labelledby={endsLabelId} className="flex flex-wrap gap-1.5">
        {COUPON_END_CHOICES.map((c) => (
          <button
            key={c.value}
            type="button"
            aria-pressed={choice === c.value}
            onClick={() => choose(c.value)}
            className={`rounded-md border px-2.5 py-1 text-xs font-medium ${
              choice === c.value
                ? 'border-[var(--color-primary)] bg-[var(--color-primary-soft)] text-[var(--color-primary-soft-fg)]'
                : 'border-[var(--color-border)] text-[var(--color-muted-fg)] hover:text-[var(--color-fg)]'
            }`}
          >
            {c.label}
          </button>
        ))}
      </div>
      <input type="hidden" name="endsAt" value={endsAt} />
      {choice === 'never' ? (
        <p className="text-xs text-[var(--color-muted-fg)]">The coupon works until you turn it off.</p>
      ) : choice === 'custom' ? (
        <Field label="End date and time" hint="In your time zone.">
          <input
            type="datetime-local"
            value={local}
            onChange={(e) => {
              setLocal(e.currentTarget.value);
              setEndsAt(instantOf(e.currentTarget.value));
            }}
            className={`${fieldInputCls} sm:w-64`}
          />
        </Field>
      ) : (
        <p className="text-xs text-[var(--color-muted-fg)]">
          Ends {new Date(endsAt).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' })}, in your time zone.
        </p>
      )}
    </div>
  );
}

export function CouponCapFields({
  initial = NONE,
  held,
}: {
  initial?: CouponLimitsInitial;
  /** Redemptions already settled, for the hint under the cap of a coupon being edited. */
  held?: number;
}): React.JSX.Element {
  const [maxRedemptions, setMaxRedemptions] = React.useState(initial.maxRedemptions === null ? '' : String(initial.maxRedemptions));
  const [maxPerUser, setMaxPerUser] = React.useState(
    initial.maxRedemptionsPerUser === null ? '' : String(initial.maxRedemptionsPerUser),
  );

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field
        label="Total uses allowed"
        hint={
          held === undefined
            ? 'Counted across every currency. Empty means no limit.'
            : `Redeemed ${held} so far. Empty means no limit. It cannot go below the redemptions already held, open checkouts included.`
        }
      >
        <input
          type="number"
          name="maxRedemptions"
          min={1}
          step={1}
          value={maxRedemptions}
          onChange={(e) => setMaxRedemptions(e.currentTarget.value)}
          className={`${fieldInputCls} font-mono`}
        />
      </Field>
      <Field label="Uses per customer" hint="Empty means no limit.">
        <input
          type="number"
          name="maxRedemptionsPerUser"
          min={1}
          step={1}
          value={maxPerUser}
          onChange={(e) => setMaxPerUser(e.currentTarget.value)}
          className={`${fieldInputCls} font-mono`}
        />
      </Field>
    </div>
  );
}
