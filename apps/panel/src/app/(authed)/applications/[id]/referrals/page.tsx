/**
 * Referrals: the programs a product runs, the partners who earn in them,
 * buyers held for review, and what each partner can be paid now. Rekey keeps
 * the ledger; the operator pays partners on their own rails.
 */

import * as React from 'react';
import Link from '@/components/Link';
import { api, getApplication, getMe, readErrorFlash } from '@/lib/api';
import type { Page } from '@/lib/paginate';
import { formatMoney } from '@/lib/format';
import {
  ATTRIBUTION_REASON,
  programTerms,
  type PayableRow,
  type ReferralAttributionRow,
  type ReferralPartnerRow,
  type ReferralProgramRow,
} from '@/lib/referrals';
import { Card, SectionHeader } from '@/components/Card';
import { Table, THead, TBody, TR, TH, TD } from '@/components/Table';
import { StatusPill } from '@/components/StatusPill';
import { Banner } from '@/components/Banner';
import { Modal } from '@/components/Modal';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { ConfirmButton } from '@/components/ConfirmButton';
import { SavedBanner } from '@/components/SavedBanner';
import { EmptyState } from '@/components/EmptyState';
import { Icon } from '@/components/Icon';
import { ApiErrorText } from '@/components/api-error';
import { BillingDisabledState } from '@/components/BillingDisabledState';
import { Field, fieldInputCls } from '@/components/Field';
import { addPartner, createProgram, reviewAttribution, setProgramStatus } from './actions';
import { REFERRAL_ERR, REFERRAL_SAVED } from './copy';

const inputCls = `${fieldInputCls} text-[var(--color-fg)]`;
const linkButtonCls = 'text-xs font-medium text-[var(--color-fg)] hover:underline disabled:opacity-60';

export default async function ReferralsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const sp = await searchParams;
  const error = typeof sp.error === 'string' ? sp.error : undefined;
  const saved = typeof sp.saved === 'string' ? sp.saved : undefined;
  const { detail, fix } = await readErrorFlash(error);
  const opensProgram = sp.newProgram === '1';
  const opensPartner = sp.newPartner === '1';

  const app = await getApplication(id);
  if (!app.billingConfig.enabled) {
    return (
      <div className="space-y-5">
        <SectionHeader title="Referrals" description="Partners who bring buyers, and the commission their payments earn." />
        <BillingDisabledState applicationId={id} />
      </div>
    );
  }

  const base = `/api/v1/tenant/applications/${encodeURIComponent(id)}/referrals`;
  const [programs, partners, review, payable, me] = await Promise.all([
    api<Page<ReferralProgramRow>>({ method: 'GET', path: `${base}/programs?limit=100` }),
    api<Page<ReferralPartnerRow>>({ method: 'GET', path: `${base}/partners?limit=100` }),
    api<Page<ReferralAttributionRow>>({ method: 'GET', path: `${base}/attributions?status=IN_REVIEW&limit=100` }),
    api<Page<PayableRow>>({ method: 'GET', path: `${base}/payable?limit=100` }),
    getMe(),
  ]);
  // Program terms and review decisions move money, so the API takes them from an OWNER or ADMIN only.
  const managesMoney = me.activeRole === 'OWNER' || me.activeRole === 'ADMIN';
  const programName = new Map(programs.items.map((p) => [p.id, p.name]));
  const partnerEmail = new Map(partners.items.map((p) => [p.id, p.email ?? 'Erased customer']));
  const errorBanner = (where: 'program' | 'partner' | 'page') =>
    error !== undefined && (where === 'page' ? !opensProgram && !opensPartner : where === 'program' ? opensProgram : opensPartner) ? (
      <Banner tone="error">
        <ApiErrorText code={error} detail={detail} fix={fix} map={REFERRAL_ERR} fallback="That change was not saved." />
      </Banner>
    ) : null;

  return (
    <div className="space-y-6">
      {saved !== undefined && REFERRAL_SAVED[saved] !== undefined && <SavedBanner message={REFERRAL_SAVED[saved]} />}
      {errorBanner('page')}

      <SectionHeader
        title="Referrals"
        count={`(${programs.items.length})`}
        description="Partners share a link or a code. When a buyer they brought pays, the partner earns commission here; refunds take it back. Rekey records what you pay partners but never moves the money."
        action={
          managesMoney && (
            <Modal modalKey="newProgram" size="lg" title="New referral program" trigger="+ New program">
              <ActionForm action={createProgram.bind(null, id)} className="space-y-4">
                {errorBanner('program')}
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Name" required>
                    <input name="name" required maxLength={120} className={inputCls} placeholder="Partner program" />
                  </Field>
                  <Field label="Key" hint="Lower case, used in links and the API." required>
                    <input name="key" required pattern="[a-z0-9][a-z0-9_\-]{0,39}" className={`${inputCls} font-mono`} placeholder="partners" />
                  </Field>
                </div>
                <fieldset className="grid gap-3 sm:grid-cols-3">
                  <Field label="Commission">
                    <select name="commissionKind" className={inputCls} defaultValue="PERCENT">
                      <option value="PERCENT">A percentage</option>
                      <option value="FLAT">A fixed amount</option>
                    </select>
                  </Field>
                  <Field label="Percentage" hint="For a percentage.">
                    <input name="percent" inputMode="decimal" className={inputCls} placeholder="20" />
                  </Field>
                  <Field label="Fixed amount" hint="For a fixed amount, e.g. 10 USD.">
                    <div className="flex gap-2">
                      <input name="amount" inputMode="decimal" className={inputCls} placeholder="10" />
                      <input name="currency" maxLength={3} className={`${inputCls} w-20 uppercase`} defaultValue={app.billingConfig.reportingCurrency} />
                    </div>
                  </Field>
                </fieldset>
                <div className="grid gap-3 sm:grid-cols-3">
                  <Field label="Pays on">
                    <select name="appliesTo" className={inputCls} defaultValue="RECURRING">
                      <option value="RECURRING">Every payment</option>
                      <option value="FIRST_PAYMENT">The first payment only</option>
                    </select>
                  </Field>
                  <Field label="Up to this many payments" hint="Empty for no limit.">
                    <input name="maxCommissionedPayments" inputMode="numeric" className={inputCls} placeholder="12" />
                  </Field>
                  <Field label="Hold, in days" hint="Before commission can be paid out. Covers refunds.">
                    <input name="holdDays" inputMode="numeric" className={inputCls} defaultValue="30" />
                  </Field>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Link window, in days" hint="How long after a click a sign-up still counts.">
                    <input name="attributionWindowDays" inputMode="numeric" className={inputCls} defaultValue="30" />
                  </Field>
                  <Field label="When two partners refer one buyer">
                    <select name="attributionModel" className={inputCls} defaultValue="LAST_TOUCH">
                      <option value="LAST_TOUCH">The latest one, until the buyer pays</option>
                      <option value="FIRST_TOUCH">The first one</option>
                    </select>
                  </Field>
                </div>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="partnerApproval" /> Approve each partner who joins before their code works
                </label>
                <SubmitButton pendingLabel="Creating…">Create program</SubmitButton>
              </ActionForm>
            </Modal>
          )
        }
      />

      {programs.items.length === 0 ? (
        <EmptyState
          icon={<Icon name="users" size={24} />}
          title="No referral program yet"
          description="Create a program, add partners, and their links start crediting buyers. Commission is earned only on verified payments."
        />
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>Program</TH>
              <TH>Commission</TH>
              <TH>Hold</TH>
              <TH>Status</TH>
              <TH align="right">
                <span className="sr-only">Actions</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {programs.items.map((p) => (
              <TR key={p.id} hover>
                <TD>
                  <div className="font-medium">{p.name}</div>
                  <div className="font-mono text-xs text-[var(--color-muted-fg)]">{p.key}</div>
                </TD>
                <TD>{programTerms(p)}</TD>
                <TD muted>{p.holdDays} days</TD>
                <TD>
                  <StatusPill status={p.status} />
                </TD>
                <TD align="right">
                  {managesMoney && p.status !== 'ARCHIVED' && (
                    <ActionForm action={setProgramStatus.bind(null, id, p.id, p.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE')} className="inline">
                      {p.status === 'ACTIVE' ? (
                        <ConfirmButton
                          title="Pause program?"
                          confirm={`Pause "${p.name}"? Its links and codes stop crediting new buyers. Buyers already credited keep earning their partners commission.`}
                          variant="subtle"
                        >
                          Pause
                        </ConfirmButton>
                      ) : (
                        <SubmitButton pendingLabel="Resuming…" className={linkButtonCls}>
                          Resume
                        </SubmitButton>
                      )}
                    </ActionForm>
                  )}
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}

      {review.items.length > 0 && (
        <Card>
          <SectionHeader
            title="Held for review"
            count={`(${review.items.length})`}
            description="These buyers' commission is not payable until you decide. Rejecting takes back what they earned their partner."
          />
          <Table className="mt-3">
            <THead>
              <TR>
                <TH>Buyer</TH>
                <TH>Partner</TH>
                <TH>Why</TH>
                <TH align="right">
                  <span className="sr-only">Decide</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {review.items.map((a) => (
                <TR key={a.id}>
                  <TD>
                    <Link href={`/applications/${id}/end-users/${a.refereeEndUserId}`}>{a.refereeEmail ?? a.refereeEndUserId}</Link>
                  </TD>
                  <TD>
                    <Link href={`/applications/${id}/referrals/partners/${a.partnerId}`}>{partnerEmail.get(a.partnerId) ?? 'Partner'}</Link>
                  </TD>
                  <TD>{ATTRIBUTION_REASON[a.reason ?? ''] ?? a.reason ?? 'Held'}</TD>
                  <TD align="right" className="space-x-3 whitespace-nowrap">
                    {managesMoney && (
                      <>
                      <ActionForm action={reviewAttribution.bind(null, id, a.id, 'ACTIVE')} className="inline">
                        <SubmitButton pendingLabel="Approving…" className={linkButtonCls}>
                          Approve
                        </SubmitButton>
                      </ActionForm>
                      <ActionForm action={reviewAttribution.bind(null, id, a.id, 'REJECTED')} className="inline">
                        <ConfirmButton title="Reject this referral?" confirm="The partner loses the commission this buyer earned them, now and later.">
                          Reject
                        </ConfirmButton>
                      </ActionForm>
                      </>
                    )}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </Card>
      )}

      {programs.items.length > 0 && (
        <div className="space-y-3">
          <SectionHeader
            title="Partners"
            count={`(${partners.items.length})`}
            description="Customers who earn in a program. Each has up to 10 codes."
            action={
              <Modal modalKey="newPartner" title="Add a partner" trigger="+ Add partner">
                <ActionForm action={addPartner.bind(null, id)} className="space-y-4">
                  {errorBanner('partner')}
                  <Field label="Program">
                    <select name="programId" className={inputCls}>
                      {programs.items
                        .filter((p) => p.status === 'ACTIVE')
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                    </select>
                  </Field>
                  <Field label="Customer id" hint="From the customer's page. They get a random code you can change." required>
                    <input name="endUserId" required className={`${inputCls} font-mono`} />
                  </Field>
                  <SubmitButton pendingLabel="Adding…">Add partner</SubmitButton>
                </ActionForm>
              </Modal>
            }
          />
          {partners.items.length > 0 && (
            <Table>
              <THead>
                <TR>
                  <TH>Partner</TH>
                  <TH>Program</TH>
                  <TH>Codes</TH>
                  <TH>Status</TH>
                </TR>
              </THead>
              <TBody>
                {partners.items.map((p) => (
                  <TR key={p.id} hover>
                    <TD>
                      <Link href={`/applications/${id}/referrals/partners/${p.id}`}>{p.email ?? 'Erased customer'}</Link>
                    </TD>
                    <TD>{programName.get(p.programId) ?? p.programKey}</TD>
                    <TD mono muted>
                      {p.codes
                        .filter((c) => c.disabledAt === null)
                        .map((c) => c.code)
                        .join(', ')}
                    </TD>
                    <TD>
                      <StatusPill status={p.status} />
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </div>
      )}

      {payable.items.length > 0 && (
        <div className="space-y-3">
          <SectionHeader
            title="Payable now"
            description="Commission past its hold and not under review, less what you have already recorded as paid. Pay partners yourself, then record the payout on their page."
          />
          <Table>
            <THead>
              <TR>
                <TH>Partner</TH>
                <TH align="right">Payable</TH>
              </TR>
            </THead>
            <TBody>
              {payable.items.map((row) => (
                <TR key={`${row.partnerId}:${row.currency}`} hover>
                  <TD>
                    <Link href={`/applications/${id}/referrals/partners/${row.partnerId}`}>{row.email ?? 'Erased customer'}</Link>
                  </TD>
                  <TD align="right">{formatMoney(row.payable, row.currency)}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
    </div>
  );
}
