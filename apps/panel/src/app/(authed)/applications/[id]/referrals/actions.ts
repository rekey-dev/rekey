'use server';

/**
 * Server actions for referral programs, partners and their money. Each
 * redirects back to the page it came from; a refusal carries the API's code
 * so the page can say why.
 */

import { redirect } from 'next/navigation';
import { api, errorQuery, PanelApiError } from '@/lib/api';
import { readMoneyForm, readProgramForm } from '@/lib/referrals';

const apiBase = (applicationId: string) => `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/referrals`;
const programsPage = (applicationId: string) => `/applications/${applicationId}/referrals`;
const partnerPage = (applicationId: string, partnerId: string) => `${programsPage(applicationId)}/partners/${partnerId}`;

/** Send one request, and land on `back` with `flags` on success or the API's code on refusal. */
async function send(
  back: string,
  request: { method: 'POST' | 'PATCH' | 'DELETE'; path: string; body?: Record<string, unknown> },
  flags: { ok: Record<string, string>; refused?: Record<string, string> },
): Promise<never> {
  try {
    await api(request);
  } catch (err) {
    if (err instanceof PanelApiError) redirect(`${back}?${await errorQuery(err, flags.refused)}`);
    throw err;
  }
  redirect(`${back}?${new URLSearchParams(flags.ok).toString()}`);
}

export async function createProgram(applicationId: string, formData: FormData): Promise<void> {
  const read = readProgramForm(formData);
  if (!read.ok) redirect(`${programsPage(applicationId)}?error=${read.code}&newProgram=1`);
  await send(
    programsPage(applicationId),
    { method: 'POST', path: `${apiBase(applicationId)}/programs`, body: read.body },
    { ok: { saved: 'program-created' }, refused: { newProgram: '1' } },
  );
}

export async function setProgramStatus(applicationId: string, programId: string, status: 'ACTIVE' | 'PAUSED'): Promise<void> {
  await send(
    programsPage(applicationId),
    { method: 'PATCH', path: `${apiBase(applicationId)}/programs/${encodeURIComponent(programId)}`, body: { status } },
    { ok: { saved: status === 'ACTIVE' ? 'program-resumed' : 'program-paused' } },
  );
}

export async function addPartner(applicationId: string, formData: FormData): Promise<void> {
  const endUserId = String(formData.get('endUserId') ?? '').trim();
  const programId = String(formData.get('programId') ?? '');
  if (endUserId === '') redirect(`${programsPage(applicationId)}?error=missing-end-user&newPartner=1`);
  await send(
    programsPage(applicationId),
    { method: 'POST', path: `${apiBase(applicationId)}/partners`, body: { programId, endUserId, status: 'APPROVED' } },
    { ok: { saved: 'partner-added' }, refused: { newPartner: '1' } },
  );
}

export async function reviewAttribution(applicationId: string, attributionId: string, status: 'ACTIVE' | 'REJECTED'): Promise<void> {
  await send(
    programsPage(applicationId),
    { method: 'POST', path: `${apiBase(applicationId)}/attributions/${encodeURIComponent(attributionId)}/review`, body: { status } },
    { ok: { saved: status === 'ACTIVE' ? 'attribution-approved' : 'attribution-rejected' } },
  );
}

export async function setPartnerStatus(
  applicationId: string,
  partnerId: string,
  status: 'APPROVED' | 'SUSPENDED',
): Promise<void> {
  await send(
    partnerPage(applicationId, partnerId),
    { method: 'PATCH', path: `${apiBase(applicationId)}/partners/${encodeURIComponent(partnerId)}`, body: { status } },
    { ok: { saved: status === 'APPROVED' ? 'partner-approved' : 'partner-suspended' } },
  );
}

export async function addCode(applicationId: string, partnerId: string, formData: FormData): Promise<void> {
  const code = String(formData.get('code') ?? '').trim();
  await send(
    partnerPage(applicationId, partnerId),
    { method: 'POST', path: `${apiBase(applicationId)}/partners/${encodeURIComponent(partnerId)}/codes`, body: code === '' ? {} : { code } },
    { ok: { saved: 'code-added' } },
  );
}

export async function disableCode(applicationId: string, partnerId: string, codeId: string): Promise<void> {
  await send(
    partnerPage(applicationId, partnerId),
    { method: 'DELETE', path: `${apiBase(applicationId)}/partners/${encodeURIComponent(partnerId)}/codes/${encodeURIComponent(codeId)}` },
    { ok: { saved: 'code-disabled' } },
  );
}

export async function recordPayout(applicationId: string, partnerId: string, formData: FormData): Promise<void> {
  const back = partnerPage(applicationId, partnerId);
  const money = readMoneyForm(String(formData.get('amount') ?? ''), String(formData.get('currency') ?? ''));
  if (!money.ok) redirect(`${back}?error=${money.code}&newPayout=1`);
  const method = String(formData.get('method') ?? '').trim();
  if (method === '') redirect(`${back}?error=missing-method&newPayout=1`);
  const externalReference = String(formData.get('externalReference') ?? '').trim();
  await send(
    back,
    {
      method: 'POST',
      path: `${apiBase(applicationId)}/partners/${encodeURIComponent(partnerId)}/payouts`,
      body: { amount: money.amount, currency: money.currency, method, ...(externalReference !== '' && { externalReference }) },
    },
    { ok: { saved: 'payout-recorded' }, refused: { newPayout: '1' } },
  );
}

export async function voidPayout(applicationId: string, partnerId: string, payoutId: string): Promise<void> {
  await send(
    partnerPage(applicationId, partnerId),
    { method: 'POST', path: `${apiBase(applicationId)}/payouts/${encodeURIComponent(payoutId)}/void` },
    { ok: { saved: 'payout-voided' } },
  );
}

export async function recordAdjustment(applicationId: string, partnerId: string, formData: FormData): Promise<void> {
  const back = partnerPage(applicationId, partnerId);
  const money = readMoneyForm(String(formData.get('amount') ?? ''), String(formData.get('currency') ?? ''), { signed: true });
  if (!money.ok) redirect(`${back}?error=${money.code}&newAdjustment=1`);
  const note = String(formData.get('note') ?? '').trim();
  if (note === '') redirect(`${back}?error=missing-note&newAdjustment=1`);
  await send(
    back,
    {
      method: 'POST',
      path: `${apiBase(applicationId)}/partners/${encodeURIComponent(partnerId)}/adjustments`,
      body: { amount: money.amount, currency: money.currency, note },
    },
    { ok: { saved: 'adjustment-recorded' }, refused: { newAdjustment: '1' } },
  );
}
