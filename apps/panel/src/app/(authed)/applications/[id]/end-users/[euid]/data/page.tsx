/**
 * End-user Data & privacy, the DSAR export and the GDPR erasure.
 *
 * These are on their own tab because they are not support actions. Everything
 * else in this console is reversible or additive; this tab is where the account
 * ends. Sitting three sections below a credit adjustment in one long scroll,
 * as it did, put the most destructive control in the product next to the most
 * routine one.
 *
 * ## Role gating
 *
 * Erase is rendered for the workspace OWNER only, matching the API floor.
 *
 * Both `DELETE …/end-users/:euid` forms are OWNER-only there. They did not use
 * to be: erasure was OWNER/ADMIN, and the plain cascade delete was the
 * per-application `write` grant alone, which a MEMBER holding `APP_ADMIN`
 * satisfies. So the path that retains the accounting record was gated harder
 * than the path that destroys it. The panel never offered the plain delete, and
 * still does not, a data-subject request wants the erasure, and an operator
 * who genuinely wants everything gone can say so through the API.
 */

import * as React from 'react';
import { errorMessage } from '@/lib/error-message';
import { getMe } from '@/lib/api';
import { ActionForm } from '@/components/ActionForm';
import { Card } from '@/components/Card';
import { Banner } from '@/components/Banner';
import { TypedConfirmButton } from '@/components/TypedConfirmButton';
import { eraseUser } from '../actions';
import { getEndUserDetail } from '../shared';
import { dangerButtonClass } from '@/components/Button';

const ERASE_ERR: Record<string, string> = {
  END_USER_NOT_FOUND: 'That customer no longer exists in this product.',
  TENANT_ROLE_INSUFFICIENT: 'Only the workspace owner can erase a customer.',
  APP_ACCESS_DENIED: 'Your access to this product does not allow this.',
};

export default async function EndUserDataPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; euid: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id, euid } = await params;
  const sp = await searchParams;
  const eraseError = typeof sp.eraseError === 'string' ? sp.eraseError : undefined;
  const erased = sp.erased === '1';

  const [detail, me] = await Promise.all([getEndUserDetail(id, euid), getMe()]);
  const isErased = detail.endUser.erasedAt !== null;
  const isOwner = me.activeRole === 'OWNER';

  return (
    <div className="space-y-4">
      {erased && (
        <Banner tone="error">
          Customer erased. Their personal details and sign-in methods were deleted. Payment records
          are kept, with nothing left that names them.
        </Banner>
      )}
      {eraseError && <Banner tone="error">{errorMessage(ERASE_ERR, eraseError)}</Banner>}

      <Card className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-[var(--color-fg)]">Export data (JSON)</h3>
            <p className="max-w-xl text-xs text-[var(--color-muted-fg)]">
              Owners and admins only. Downloads everything Rekey stores about this customer (profile,
              linked sign-in accounts, sign-in history, billing, credits, usage, security events) as
              one JSON file. Use it when someone asks for a copy of their data under GDPR or CCPA.
              Passwords, sign-in secrets and two-step codes are never included.
            </p>
          </div>
          <a
            href={`/applications/${id}/end-users/${euid}/export`}
            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm hover:bg-[var(--color-surface-muted)]"
            title="Download this customer's stored data as a JSON file"
          >
            Export data (JSON)
          </a>
        </div>
      </Card>

      <Card className="space-y-3 border-red-300 dark:border-red-800">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-red-700 dark:text-red-400">Erase (GDPR)</h3>
            <p className="max-w-xl text-xs text-[var(--color-muted-fg)]">
              Workspace owner only. Permanently erases this customer&apos;s personal details and sign-in
              methods (email, profile, linked accounts, sessions, two-step sign-in, passkeys). The
              account is kept as an empty marker so they can never sign in again. This is not a plain
              delete: payment records (payments, subscriptions, licences, credits, usage) are{' '}
              <strong>kept, with nothing left that names them</strong>, because accounting and the
              law require it. A live subscription with a payment provider is cancelled first, if the
              provider allows it. This cannot be undone.
            </p>
          </div>
          {isErased ? (
            <span
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm text-[var(--color-muted-fg)] opacity-60"
              title="This customer has already been erased"
            >
              Already erased
            </span>
          ) : isOwner ? (
            <ActionForm action={eraseUser.bind(null, id, euid)} className="inline">
              <TypedConfirmButton
                expected={detail.endUser.email}
                title="Erase this customer (GDPR)?"
                description={
                  "This permanently deletes the customer's personal details and sign-in methods, so they can " +
                  'never sign in again. Payment records are kept, with nothing left that names them. This cannot be undone.'
                }
                triggerLabel="Erase (GDPR)"
                confirmLabel="Erase permanently"
                triggerClassName={dangerButtonClass('sm')}
              />
            </ActionForm>
          ) : (
            <span className="max-w-[14rem] text-right text-xs text-[var(--color-muted-fg)]">
              Restricted to the workspace owner. Your role is {me.activeRole.toLowerCase()}.
            </span>
          )}
        </div>
      </Card>
    </div>
  );
}
