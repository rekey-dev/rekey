/**
 * One referral partner: what they are owed per currency, their codes, the
 * payouts recorded for them, and every ledger entry behind the balance.
 */

import * as React from 'react';
import Link from '@/components/Link';
import { api, getMe, readErrorFlash } from '@/lib/api';
import type { Page } from '@/lib/paginate';
import { formatMoney } from '@/lib/format';
import type { CommissionEntryRow, ReferralBalance, ReferralPartnerRow, ReferralPayoutRow } from '@/lib/referrals';
import { Card, SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { StatusPill } from '@/components/StatusPill';
import { Banner } from '@/components/Banner';
import { Modal } from '@/components/Modal';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { ConfirmButton } from '@/components/ConfirmButton';
import { SavedBanner } from '@/components/SavedBanner';
import { StatTile } from '@/components/StatTile';
import { ApiErrorText } from '@/components/api-error';
import { Field, FieldRowAction, fieldInputCls, fieldRowCls } from '@/components/Field';
import { addCode, disableCode, recordAdjustment, recordPayout, setPartnerStatus, voidPayout } from '../../actions';
import { REFERRAL_ERR, REFERRAL_SAVED } from '../../copy';

const inputCls = `${fieldInputCls} text-[var(--color-fg)]`;
const linkButtonCls = 'text-xs font-medium text-[var(--color-fg)] hover:underline disabled:opacity-60';

const ENTRY_LABEL: Record<CommissionEntryRow['kind'], string> = {
  ACCRUAL: 'Earned',
  REVERSAL: 'Refunded',
  ADJUSTMENT: 'Adjustment',
  PAYOUT: 'Payout',
};

/** The notes Rekey writes itself; an operator's own note is shown as written. */
const SYSTEM_NOTE: Record<string, string> = {
  payout_voided: 'payout voided',
  attribution_rejected: 'referral rejected in review',
  refund_failed: 'refund failed, commission restored',
};

export default async function PartnerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; partnerId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id, partnerId } = await params;
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const saved = typeof sp.saved === 'string' ? sp.saved : undefined;
  const { detail, fix } = await readErrorFlash(error);
  const opensPayout = sp.newPayout === '1';
  const opensAdjustment = sp.newAdjustment === '1';

  const base = `/api/v1/tenant/applications/${encodeURIComponent(id)}/referrals/partners/${encodeURIComponent(partnerId)}`;
  const [{ partner, balances }, ledger, payouts, me] = await Promise.all([
    api<{ partner: ReferralPartnerRow; balances: ReferralBalance[] }>({ method: 'GET', path: base }),
    api<Page<CommissionEntryRow>>({ method: 'GET', path: `${base}/ledger?limit=100` }),
    api<Page<ReferralPayoutRow>>({ method: 'GET', path: `${base}/payouts?limit=100` }),
    getMe(),
  ]);
  // Payouts and adjustments change what a partner is owed; the API takes them from an OWNER or ADMIN only.
  const managesMoney = me.activeRole === 'OWNER' || me.activeRole === 'ADMIN';
  const errorBanner = (where: 'payout' | 'adjustment' | 'page') =>
    error !== undefined &&
    (where === 'page' ? !opensPayout && !opensAdjustment : where === 'payout' ? opensPayout : opensAdjustment) ? (
      <Banner tone="error">
        <ApiErrorText code={error} detail={detail} fix={fix} map={REFERRAL_ERR} fallback="That change was not saved." />
      </Banner>
    ) : null;
  const currencies = balances.map((b) => b.currency);
  const activeCodes = partner.codes.filter((c) => c.disabledAt === null);

  return (
    <div className="space-y-6">
      {saved !== undefined && REFERRAL_SAVED[saved] !== undefined && <SavedBanner message={REFERRAL_SAVED[saved]} />}
      {errorBanner('page')}

      <SectionHeader
        title={
          <span className="flex items-center gap-3">
            Partner <StatusPill status={partner.status} />
          </span>
        }
        description={
          <>
            {partner.endUserId !== null ? (
              <Link href={`/applications/${id}/end-users/${partner.endUserId}`}>{partner.email ?? partner.endUserId}</Link>
            ) : (
              'This customer was erased. The ledger is kept.'
            )}{' '}
            in <span className="font-mono">{partner.programKey}</span>.{' '}
            <Link href={`/applications/${id}/referrals`}>All referrals</Link>
          </>
        }
        action={
          <ActionForm action={setPartnerStatus.bind(null, id, partner.id, partner.status === 'APPROVED' ? 'SUSPENDED' : 'APPROVED')}>
            {partner.status === 'APPROVED' ? (
              <ConfirmButton
                title="Suspend partner?"
                confirm="Their codes stop crediting buyers and their buyers' payments earn nothing new. What they already earned stays in the ledger."
              >
                Suspend
              </ConfirmButton>
            ) : (
              <SubmitButton pendingLabel="Approving…">Approve</SubmitButton>
            )}
          </ActionForm>
        }
      />

      <div className="grid gap-3 sm:grid-cols-3">
        {balances.length === 0 ? (
          <StatTile title="Earned" value="Nothing yet" />
        ) : (
          balances.flatMap((b) => [
            <StatTile key={`${b.currency}:balance`} title={`Balance, ${b.currency}`} value={formatMoney(b.balance, b.currency)} />,
            <StatTile key={`${b.currency}:payable`} title={`Payable now, ${b.currency}`} value={formatMoney(b.payable, b.currency)} />,
          ])
        )}
      </div>

      <Card>
        <SectionHeader title="Codes" count={`(${activeCodes.length})`} description="Codes are not case-sensitive. A link is your site's address with ?ref= and the code." />
        <ul className="mt-3 space-y-2">
          {activeCodes.map((c) => (
            <li key={c.id} className="flex items-center justify-between gap-3">
              <span className="font-mono text-sm">{c.code}</span>
              <ActionForm action={disableCode.bind(null, id, partner.id, c.id)} className="inline">
                <ConfirmButton title="Turn off code?" confirm={`Links and typed codes using "${c.code}" stop crediting new buyers.`} variant="subtle">
                  Turn off
                </ConfirmButton>
              </ActionForm>
            </li>
          ))}
        </ul>
        <ActionForm action={addCode.bind(null, id, partner.id)} className={`${fieldRowCls} mt-4 sm:grid-cols-[1fr_auto]`}>
          <Field label="New code" hint="4 to 40 letters, digits, _ or -. Empty for a random one.">
            <input name="code" pattern="[A-Za-z0-9_\-]{4,40}" className={`${inputCls} font-mono`} />
          </Field>
          <FieldRowAction>
            <SubmitButton pendingLabel="Adding…">Add code</SubmitButton>
          </FieldRowAction>
        </ActionForm>
      </Card>

      <SectionHeader
        title="Payouts"
        count={`(${payouts.items.length})`}
        description="Pay the partner yourself, then record it here. Rekey never moves money."
        action={
          managesMoney && (
            <div className="flex gap-2">
              <Modal modalKey="newAdjustment" title="Adjust the balance" trigger="Adjust" triggerClassName={linkButtonCls}>
                <ActionForm action={recordAdjustment.bind(null, id, partner.id)} className="space-y-4">
                  {errorBanner('adjustment')}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Amount" hint="Negative to take off." required>
                      <input name="amount" required inputMode="decimal" className={inputCls} placeholder="-5.00" />
                    </Field>
                    <Field label="Currency" required>
                      <input name="currency" required maxLength={3} className={`${inputCls} uppercase`} defaultValue={currencies[0] ?? ''} />
                    </Field>
                  </div>
                  <Field label="Why" required>
                    <input name="note" required maxLength={500} className={inputCls} />
                  </Field>
                  <SubmitButton pendingLabel="Recording…">Record adjustment</SubmitButton>
                </ActionForm>
              </Modal>
              <Modal modalKey="newPayout" title="Record a payout" trigger="+ Record payout">
                <ActionForm action={recordPayout.bind(null, id, partner.id)} className="space-y-4">
                  {errorBanner('payout')}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Amount" hint="No more than is payable now." required>
                      <input name="amount" required inputMode="decimal" className={inputCls} />
                    </Field>
                    <Field label="Currency" required>
                      <select name="currency" className={inputCls}>
                        {balances.map((b) => (
                          <option key={b.currency} value={b.currency}>
                            {b.currency}, {formatMoney(b.payable, b.currency)} payable
                          </option>
                        ))}
                      </select>
                    </Field>
                  </div>
                  <Field label="Paid by" required>
                    <input name="method" required maxLength={60} className={inputCls} placeholder="Bank transfer" />
                  </Field>
                  <Field label="Your reference" hint="Optional, such as the transfer id.">
                    <input name="externalReference" maxLength={200} className={inputCls} />
                  </Field>
                  <SubmitButton pendingLabel="Recording…">Record payout</SubmitButton>
                </ActionForm>
              </Modal>
            </div>
          )
        }
      />
      {payouts.items.length > 0 && (
        <Table>
          <THead>
            <TR>
              <TH>Recorded</TH>
              <TH>Paid by</TH>
              <TH align="right">Amount</TH>
              <TH>Status</TH>
              <TH align="right">
                <span className="sr-only">Actions</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {payouts.items.map((p) => (
              <TR key={p.id}>
                <TD muted>{new Date(p.createdAt).toLocaleDateString('en-GB')}</TD>
                <TD>
                  {p.method}
                  {p.externalReference !== null && <span className="ml-2 font-mono text-xs text-[var(--color-muted-fg)]">{p.externalReference}</span>}
                </TD>
                <TD align="right">{formatMoney(p.amount, p.currency)}</TD>
                <TD>
                  <StatusPill status={p.status} />
                </TD>
                <TD align="right">
                  {managesMoney && p.status === 'RECORDED' && (
                    <ActionForm action={voidPayout.bind(null, id, partner.id, p.id)} className="inline">
                      <ConfirmButton title="Void payout?" confirm="Only for a payout recorded in error. The amount goes back into the partner's balance." variant="subtle">
                        Void
                      </ConfirmButton>
                    </ActionForm>
                  )}
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}

      <SectionHeader title="Ledger" description="Every change to the balance, newest first. Earned commission is payable once its hold ends." />
      {ledger.items.length === 0 ? (
        <p className="text-sm text-[var(--color-muted-fg)]">Nothing yet. Commission appears when a buyer this partner brought pays.</p>
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>When</TH>
              <TH>What</TH>
              <TH>Payable from</TH>
              <TH align="right">Amount</TH>
            </TR>
          </THead>
          <TBody>
            {ledger.items.map((e) => (
              <TR key={e.id}>
                <TD muted>{new Date(e.createdAt).toLocaleDateString('en-GB')}</TD>
                <TD>
                  {ENTRY_LABEL[e.kind]}
                  {e.note !== null && <span className="ml-2 text-xs text-[var(--color-muted-fg)]">{SYSTEM_NOTE[e.note] ?? e.note}</span>}
                </TD>
                <TD muted>{new Date(e.availableAt).toLocaleDateString('en-GB')}</TD>
                <TD align="right">{formatMoney(e.amount, e.currency)}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
    </div>
  );
}
